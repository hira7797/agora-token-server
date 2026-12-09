const { requireAdmin, error } = require('./_lib/admin');

// Read-only aggregate statistics. Counts are calculated server-side over the
// complete collection, not from the admin page's capped 300-item history.
module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const { firebase } = await requireAdmin(req);
    const db = firebase.firestore();

    // Asia/Riyadh is UTC+03:00 throughout the year.
    const now = Date.now();
    const DAY_MS = 86400000;
    const RIYADH_OFFSET_MS = 3 * 3600000;
    const dayStart = Math.floor((now + RIYADH_OFFSET_MS) / DAY_MS) * DAY_MS - RIYADH_OFFSET_MS;
    const users = db.collection('users');
    const requests = db.collection('verification_requests');

    const queries = [
      users.count().get(),
      users.where('createdDate', '>=', dayStart).count().get(),
      users.where('isVerified', '==', true).count().get(),
      requests.where('status', '==', 'pending').count().get(),
      requests.where('status', '==', 'verified').count().get(),
      requests.where('status', '==', 'rejected').count().get(),
      requests.where('approvedByMethod', '==', 'automatic').count().get(),
      requests.where('approvedByMethod', '==', 'manual').count().get()
    ];
    const results = await Promise.all(queries);
    const count = i => results[i].data().count;
    return res.status(200).json({
      ok: true,
      asOf: now,
      todayTimezone: 'Asia/Riyadh',
      newUsersField: 'createdDate',
      totals: {
        registeredUsers: count(0),
        newUsersToday: count(1),
        verifiedUsers: count(2),
        pendingRequests: count(3),
        approvedRequests: count(4),
        rejectedRequests: count(5),
        automaticApprovals: count(6),
        manualApprovalsTracked: count(7)
      },
      // Pre-existing manually verified requests don't have reviewMethod;
      // never mislabel those as automatic.
      legacyApprovedWithoutMethod: Math.max(0, count(4) - count(6) - count(7))
    });
  } catch (err) { error(res, err); }
};
