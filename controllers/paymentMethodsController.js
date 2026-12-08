const SavedCards = require('../services/savedCards');
const AuditLog = require('../models/AuditLog');

/**
 * Profile > Billing & Payments > Payment Methods: the patient's saved cards,
 * kept by Stripe (services/savedCards.js).
 */
function fail(res, error, fallback) {
  if (error instanceof SavedCards.SavedCardsError) {
    return res.status(error.status).json({ success: false, message: error.message });
  }
  console.error(`${fallback}:`, error.message);
  return res.status(502).json({
    success: false,
    message: "We couldn't reach our card provider. Please try again.",
  });
}

/** GET /api/profile/payment-methods */
async function listCards(req, res) {
  try {
    const cards = await SavedCards.list(req.user.id);
    res.json({ success: true, cards });
  } catch (error) {
    fail(res, error, 'listCards');
  }
}

/** POST /api/profile/payment-methods/setup: opens the app's card sheet. */
async function startAddCard(req, res) {
  try {
    const session = await SavedCards.setupSession(req.user.id);
    res.json({ success: true, data: session });
  } catch (error) {
    fail(res, error, 'startAddCard');
  }
}

/** PUT /api/profile/payment-methods/:id/default */
async function setDefaultCard(req, res) {
  try {
    await SavedCards.setDefault(req.user.id, req.params.id);
    await AuditLog.logSecurityEvent(req, req.user.id, 'patient', req.user.email,
      'payment_method_default', 'success', req.params.id);
    res.json({ success: true, message: 'Default card changed' });
  } catch (error) {
    fail(res, error, 'setDefaultCard');
  }
}

/** DELETE /api/profile/payment-methods/:id */
async function removeCard(req, res) {
  try {
    await SavedCards.remove(req.user.id, req.params.id);
    await AuditLog.logSecurityEvent(req, req.user.id, 'patient', req.user.email,
      'payment_method_removed', 'success', req.params.id);
    res.json({ success: true, message: 'Card removed' });
  } catch (error) {
    fail(res, error, 'removeCard');
  }
}

module.exports = { listCards, startAddCard, setDefaultCard, removeCard };
