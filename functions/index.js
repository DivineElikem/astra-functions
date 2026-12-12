const { onRequest } = require("firebase-functions/v2/https");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const { FieldValue } = require("firebase-admin/firestore");
const express = require("express");
require("dotenv").config(); // local testing only; in production set secrets in the Functions environment

const {
  isValidPaystackSignature,
  parseAmount,
  addMoney,
  createTransferRecipient,
  transferFunds,
} = require("./utils/helper_utils");

admin.initializeApp();
const db = admin.firestore();

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

class ClientError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * Require a Firebase Auth ID token: "Authorization: Bearer <idToken>".
 * The verified user id is put on req.uid. The client never chooses whose
 * wallet is debited: it is always the signed-in user's.
 */
const requireAuth = async (req, res, next) => {
  const header = req.get("Authorization") || "";
  const match = header.match(/^Bearer (.+)$/);
  if (!match) return res.status(401).json({ error: "Missing Authorization bearer token" });
  try {
    const decoded = await admin.auth().verifyIdToken(match[1]);
    req.uid = decoded.uid;
    return next();
  } catch (error) {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
};

/** Work out which user a Paystack charge belongs to. */
const getDepositUserId = (metadata) => {
  if (!metadata) return null;
  if (typeof metadata === "object") {
    if (metadata.userId) return String(metadata.userId);
    metadata = JSON.stringify(metadata);
  }
  // Legacy: the user id is embedded in the checkout page's referrer URL.
  const referrerMatch = String(metadata).match(/referrer":"([^"]+)/);
  const userIdMatch = referrerMatch && referrerMatch[1].match(/\/([\w\d]+)\?/);
  return userIdMatch ? userIdMatch[1] : null;
};

app.get("/", (req, res) => {
  res.send("Astra Pay API");
});

// Paystack deposit webhook
app.post("/depositWebhook", async (req, res) => {
  const signature = req.get("x-paystack-signature");
  if (!isValidPaystackSignature(req.rawBody, signature, process.env.PAYSTACK_SECRET)) {
    logger.warn("Rejected webhook with invalid Paystack signature");
    return res.status(401).send("Invalid signature");
  }

  const event = req.body || {};
  if (event.event !== "charge.success") return res.status(200).send();

  const data = event.data || {};
  if (data.status !== "success" || !data.reference || typeof data.amount !== "number") {
    return res.status(200).send();
  }

  const userId = getDepositUserId(data.metadata);
  const amount = Math.round(data.amount) / 100; // Paystack sends pesewas
  // One document per Paystack reference makes the webhook idempotent:
  // Paystack retries deliveries, and a retry must not credit the wallet twice.
  const depositRef = db.collection("deposits").doc(String(data.reference));

  try {
    await db.runTransaction(async (t) => {
      const existing = await t.get(depositRef);
      if (existing.exists) return;

      const profileRef = userId ? db.collection("profiles").doc(userId) : null;
      const profileDoc = profileRef ? await t.get(profileRef) : null;
      const credited = Boolean(profileDoc && profileDoc.exists);

      t.set(depositRef, {
        userId,
        amount,
        status: credited ? "credited" : "unassigned",
        paystackStatus: data.status,
        paidAt: data.paid_at || data.created_at || null,
        channel: data.channel || null,
        bank: data.authorization ? data.authorization.bank || null : null,
        createdAt: FieldValue.serverTimestamp(),
      });

      if (credited) {
        const balance = profileDoc.data().walletBalance || 0;
        t.update(profileRef, { walletBalance: addMoney(balance, amount) });
      }
    });
    return res.status(200).send();
  } catch (error) {
    logger.error("Error processing deposit:", error);
    return res.status(500).send("Internal Server Error");
  }
});

// Wallet-to-wallet transfer from the signed-in user
app.post("/transferFunds", requireAuth, async (req, res) => {
  const senderId = req.uid;
  const { sender_id: claimedSender, recipient_id: recipientId, description } = req.body || {};
  const amount = parseAmount(req.body && req.body.amount);

  if (claimedSender && claimedSender !== senderId) {
    return res.status(403).json({ error: "You can only send from your own wallet" });
  }
  if (!recipientId || typeof recipientId !== "string" || amount === null) {
    return res.status(400).json({ error: "Invalid request parameters" });
  }
  if (recipientId === senderId) {
    return res.status(400).json({ error: "Cannot transfer to yourself" });
  }

  const senderRef = db.collection("profiles").doc(senderId);
  const recipientRef = db.collection("profiles").doc(recipientId);

  try {
    await db.runTransaction(async (t) => {
      const [senderDoc, recipientDoc] = await Promise.all([t.get(senderRef), t.get(recipientRef)]);
      if (!senderDoc.exists || !recipientDoc.exists) {
        throw new ClientError(404, "Sender or recipient not found");
      }
      const senderBalance = senderDoc.data().walletBalance || 0;
      if (senderBalance < amount) throw new ClientError(400, "Insufficient funds");

      t.update(senderRef, { walletBalance: addMoney(senderBalance, -amount) });
      t.update(recipientRef, {
        walletBalance: addMoney(recipientDoc.data().walletBalance || 0, amount),
      });
      t.set(db.collection("transactions").doc(), {
        amount,
        sender_id: senderId,
        recipient_id: recipientId,
        description: typeof description === "string" ? description.slice(0, 200) : "",
        status: "success",
        createdAt: FieldValue.serverTimestamp(),
      });
    });
    return res.status(200).json({ message: "Transfer successful" });
  } catch (error) {
    if (error instanceof ClientError) return res.status(error.status).json({ error: error.message });
    logger.error("Transfer error:", error);
    return res.status(500).json({ error: "Transfer failed" });
  }
});

// Withdraw from the signed-in user's wallet to mobile money
app.post("/withdrawfunds", requireAuth, async (req, res) => {
  const userId = req.uid;
  const { phone, network } = req.body || {};
  const amount = parseAmount(req.body && req.body.amount);

  if (!phone || !/^\+?\d{9,15}$/.test(String(phone)) || !network || amount === null) {
    return res.status(400).json({ error: "Invalid request parameters" });
  }

  const profileRef = db.collection("profiles").doc(userId);
  const withdrawalRef = db.collection("withdrawals").doc();

  // 1. Debit the wallet first, atomically, so the same balance can't be withdrawn twice.
  try {
    await db.runTransaction(async (t) => {
      const profileDoc = await t.get(profileRef);
      if (!profileDoc.exists) throw new ClientError(404, "Profile not found");
      const balance = profileDoc.data().walletBalance || 0;
      if (balance < amount) throw new ClientError(400, "Insufficient funds");

      t.update(profileRef, { walletBalance: addMoney(balance, -amount) });
      t.set(withdrawalRef, {
        userId,
        amount,
        phone: String(phone),
        network: String(network),
        status: "pending",
        createdAt: FieldValue.serverTimestamp(),
      });
    });
  } catch (error) {
    if (error instanceof ClientError) return res.status(error.status).json({ error: error.message });
    logger.error("Withdrawal debit error:", error);
    return res.status(500).json({ error: "Withdrawal failed" });
  }

  // 2. Pay out through Paystack. Refund the wallet only when we know no money moved.
  let transferAttempted = false;
  try {
    const recipient = await createTransferRecipient(String(phone), String(network));
    if (!recipient || !recipient.recipient_code) throw new Error("Recipient code not found");
    transferAttempted = true;
    const result = await transferFunds(recipient.recipient_code, amount, withdrawalRef.id);
    await withdrawalRef.update({
      status: "submitted",
      paystackStatus: result && result.data ? result.data.status || null : null,
      transferCode: result && result.data ? result.data.transfer_code || null : null,
    });
    return res.status(200).json({ message: "Withdrawal submitted", withdrawalId: withdrawalRef.id });
  } catch (error) {
    if (transferAttempted && !error.definitelyNotSent) {
      // Timeout or Paystack 5xx: the payout may have succeeded. Don't refund
      // automatically (that could pay out twice); check the transfer by its
      // reference (the withdrawal id) in the Paystack dashboard first.
      logger.error("Withdrawal outcome unknown, flagged for review:", withdrawalRef.id, error);
      await withdrawalRef.update({ status: "needs_review" }).catch(() => {});
      return res.status(202).json({
        message: "Withdrawal is being checked; your balance will be corrected if it did not go through",
        withdrawalId: withdrawalRef.id,
      });
    }
    logger.error("Withdrawal payout failed, refunding:", error);
    try {
      await db.runTransaction(async (t) => {
        const profileDoc = await t.get(profileRef);
        t.update(profileRef, {
          walletBalance: addMoney(profileDoc.data().walletBalance || 0, amount),
        });
        t.update(withdrawalRef, { status: "failed_refunded" });
      });
    } catch (refundError) {
      logger.error("REFUND FAILED, manual action needed:", withdrawalRef.id, refundError);
      await withdrawalRef.update({ status: "refund_failed" }).catch(() => {});
      return res.status(500).json({ error: "Payout failed and refund is pending", withdrawalId: withdrawalRef.id });
    }
    return res.status(502).json({ error: "Payout failed; your wallet has been refunded" });
  }
});

// Export the Express app as a single Cloud Function
exports.api = onRequest(app);
