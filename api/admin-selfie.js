'use strict';

const cloudinary = require('cloudinary').v2;
const { requireAdmin, error } = require('./_lib/admin');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, private');
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const { firebase } = await requireAdmin(req);
    const uid = typeof req.query.uid === 'string' ? req.query.uid : '';
    if (!/^[A-Za-z0-9_-]{6,128}$/.test(uid)) {
      return res.status(400).json({ error: 'Invalid UID' });
    }

    const snapshot = await firebase.firestore()
      .collection('verification_requests').doc(uid).get();
    if (!snapshot.exists) return res.status(404).json({ error: 'Request not found' });

    const record = snapshot.data() || {};
    const publicId = record.selfieVerificationPublicId;
    const expectedPrefix = `salam_match/private_verifications/${uid}/`;
    if (typeof publicId !== 'string' || !publicId.startsWith(expectedPrefix)) {
      return res.status(400).json({ error: 'Private verification selfie missing or does not belong to this user' });
    }

    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    const apiKey = process.env.CLOUDINARY_API_KEY;
    const apiSecret = process.env.CLOUDINARY_API_SECRET;
    if (!cloudName || !apiKey || !apiSecret) {
      return res.status(503).json({ error: 'Cloudinary environment configuration missing' });
    }

    cloudinary.config({
      cloud_name: cloudName,
      api_key: apiKey,
      api_secret: apiSecret,
      secure: true
    });

    // The original implementation hard-coded JPG, although the mobile upload
    // accepts any image format (e.g., PNG or WEBP). Resolve the actual format
    // from Cloudinary before constructing the short-lived authenticated URL.
    let asset;
    try {
      asset = await cloudinary.api.resource(publicId, {
        resource_type: 'image',
        type: 'authenticated'
      });
    } catch (cause) {
      const code = Number(cause && (cause.http_code || cause.statusCode));
      console.error('Private selfie Cloudinary lookup failed:', {
        uid, status: Number.isFinite(code) ? code : undefined,
        message: String(cause && cause.message || 'unknown').slice(0, 220)
      });
      if (code === 404) return res.status(404).json({ error: 'Private selfie not found in Cloudinary' });
      return res.status(502).json({ error: 'Cloudinary could not locate the verification selfie' });
    }

    if (asset.public_id !== publicId || asset.type !== 'authenticated' ||
        asset.resource_type !== 'image') {
      return res.status(502).json({ error: 'Cloudinary returned unexpected verification asset metadata' });
    }

    const format = String(asset.format || '').toLowerCase();
    if (!/^[a-z0-9]{2,12}$/.test(format)) {
      return res.status(502).json({ error: 'Unsupported or unknown selfie image format' });
    }

    const url = cloudinary.utils.private_download_url(publicId, format, {
      type: 'authenticated',
      resource_type: 'image',
      expires_at: Math.floor(Date.now() / 1000) + 120
    });

    if (!url.startsWith('https://')) {
      return res.status(502).json({ error: 'Could not generate secure selfie URL' });
    }

    return res.status(200).json({ url });
  } catch (err) {
    return error(res, err);
  }
};
