'use strict';
/**
 * Server-side face comparison for Shaadi360.
 *
 * SECURITY:
 * - The mobile client cannot provide a face similarity result or mark a user verified.
 * - Compares images obtained from the canonical Firestore verification request.
 * - No automatic badge approval: a single frame is not reliable liveness proof.
 * - Writes only decision support metadata; existing manual approval remains intact.
 *
 * Configure AWS_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and existing
 * CLOUDINARY_* and FIREBASE_SERVICE_ACCOUNT_BASE64 values on Vercel.
 */
const https = require('node:https');
const cloudinary = require('cloudinary').v2;
const {
  RekognitionClient, CompareFacesCommand, DetectFacesCommand
} = require('@aws-sdk/client-rekognition');
const { app } = require('./_lib/admin');

function fail(res, status, message) {
  return res.status(status).json({ ok: false, error: message });
}
function httpsDownload(url, maxBytes = 9 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    if (!/^https:\/\//i.test(url)) return reject(new Error('HTTPS URL required'));
    const parsed = new URL(url);
    // Allow only trusted image hosts, not user-supplied destinations.
    if (!['res.cloudinary.com', 'api.cloudinary.com'].includes(parsed.hostname))
      return reject(new Error('Unexpected image host'));
    const req = https.get(url, { timeout: 12000 }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        return reject(new Error('Image unavailable: HTTP ' + response.statusCode));
      }
      const chunks = [];
      let length = 0;
      response.on('data', chunk => {
        length += chunk.length;
        if (length > maxBytes) {
          response.destroy(new Error('Image exceeds limit'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve(Buffer.concat(chunks)));
      response.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Image download timeout')));
    req.on('error', reject);
  });
}
function validatedProfileUrl(value) {
  if (typeof value !== 'string') throw new Error('Profile photo is missing');
  const parsed = new URL(value);
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'res.cloudinary.com' ||
      !/^\/[^/]+\/image\/upload\//.test(parsed.pathname)) {
    throw new Error('Profile photo must be an uploaded Cloudinary image');
  }
  return value;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return fail(res, 405, 'Method not allowed');
  try {
    if (!process.env.AWS_REGION || !process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY) {
      return fail(res, 503, 'Server face matching not configured; manual review remains available');
    }
    const authorization = String(req.headers.authorization || '');
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    if (!token) return fail(res, 401, 'Login required');
    const firebase = app();
    const auth = await firebase.auth().verifyIdToken(token, true);
    const uid = auth.uid;
    if (!/^[A-Za-z0-9_-]{6,128}$/.test(uid)) return fail(res, 400, 'Invalid user');

    const db = firebase.firestore();
    const requestRef = db.collection('verification_requests').doc(uid);
    const snap = await requestRef.get();
    if (!snap.exists) return fail(res, 404, 'Verification request missing');
    const d = snap.data() || {};
    if (d.status !== 'pending') return fail(res, 409, 'Request is not pending');
    const submittedAt = Number(d.submittedAt);
    if (!Number.isSafeInteger(submittedAt) || submittedAt <= 0)
      return fail(res, 400, 'Invalid submission timestamp');
    if (typeof d.selfieVerificationPublicId !== 'string' ||
        !d.selfieVerificationPublicId.startsWith('salam_match/private_verifications/' + uid + '/')) {
      return fail(res, 400, 'Invalid private selfie ownership');
    }
    // Prevent cost amplification on repeated requests. Requests have a unique submission timestamp.
    if (d.autoFaceCheck?.submittedAt === submittedAt) {
      return res.status(200).json({ ok: true, status: d.autoFaceCheck.status, source: 'cached' });
    }
    const started = await db.runTransaction(async tx => {
      const current = await tx.get(requestRef);
      const data = current.data() || {};
      if (data.status !== 'pending' || data.submittedAt !== submittedAt)
        return false;
      if (data.autoFaceCheck?.submittedAt === submittedAt)
        return false;
      if (data.autoFaceCheck?.lockUntil > Date.now()) return false;
      tx.update(requestRef, {
        autoFaceCheck: {
          submittedAt, status: 'processing',
          lockUntil: Date.now() + 120000,
          requestedAt: Date.now()
        }
      });
      return true;
    });
    if (!started) return res.status(202).json({ ok: true, status: 'processing' });

    let result;
    try {
      const profile = validatedProfileUrl(d.profileImageUrl);
      if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET)
        throw new Error('Cloudinary server environment missing');
      cloudinary.config({
        cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
        api_key: process.env.CLOUDINARY_API_KEY,
        api_secret: process.env.CLOUDINARY_API_SECRET, secure: true
      });
      const resource = await cloudinary.api.resource(d.selfieVerificationPublicId, {
        type: 'authenticated', resource_type: 'image'
      });
      const format = String(resource.format || 'jpg').toLowerCase();
      if (!/^(jpg|jpeg|png|webp)$/.test(format))
        throw new Error('Unsupported selfie format');
      const expiresAt = Math.floor(Date.now() / 1000) + 90;
      const selfieUrl = cloudinary.utils.private_download_url(
        d.selfieVerificationPublicId, format,
        { type: 'authenticated', resource_type: 'image', expires_at: expiresAt }
      );
      const [profileBytes, selfieBytes] = await Promise.all([
        httpsDownload(profile), httpsDownload(selfieUrl)
      ]);
      const rekognition = new RekognitionClient({ region: process.env.AWS_REGION });
      // Reject multiple faces in selfie. Model confidence is not liveness.
      const faces = await rekognition.send(new DetectFacesCommand({
        Image: { Bytes: selfieBytes }, Attributes: ['DEFAULT']
      }));
      if ((faces.FaceDetails || []).length !== 1) {
        result = { status: 'review', reason: 'Selfie must contain exactly one face' };
      } else {
        const match = await rekognition.send(new CompareFacesCommand({
          SourceImage: { Bytes: profileBytes },
          TargetImage: { Bytes: selfieBytes },
          SimilarityThreshold: 0
        }));
        const similarities = (match.FaceMatches || []).map(f => f.Similarity || 0);
        const similarity = Math.max(0, ...similarities);
        const status = similarity >= 96 ? 'likely_match' :
          similarity < 65 ? 'different_face' : 'review';
        result = {
          status, similarity: Math.round(similarity * 100) / 100,
          reason: 'Single-frame face match is not proof of liveness'
        };
      }
    } catch (e) {
      console.error('Auto face match unavailable:', e.message);
      result = { status: 'review', reason: 'Face comparison unavailable' };
    }

    await db.runTransaction(async tx => {
      const current = await tx.get(requestRef);
      const data = current.data() || {};
      if (data.status !== 'pending' || data.submittedAt !== submittedAt)
        return;
      tx.update(requestRef, {
        autoFaceCheck: {
          submittedAt,
          status: result.status,
          similarity: result.similarity ?? null,
          reason: result.reason,
          checkedAt: Date.now(),
          provider: 'aws-rekognition',
          // No trusted liveness proof supplied by this single-image camera flow.
          livenessVerified: false
        }
      });
    });
    return res.status(200).json({
      ok: true, status: result.status,
      // Never expose server scores as authorization decisions.
      message: 'Face analysis saved; final verification still requires trusted liveness or manual review'
    });
  } catch (e) {
    console.error('auto-face-check error:', e.message);
    const code = ['auth/argument-error', 'auth/id-token-expired'].includes(e.code) ? 401 : 500;
    return fail(res, code, code === 401 ? 'Invalid session' : 'Face verification temporarily unavailable');
  }
};
