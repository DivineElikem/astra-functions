const crypto = require("crypto");
const axios = require("axios");
const logger = require("firebase-functions/logger");

/**
 * Check that a webhook request really came from Paystack.
 * Paystack signs the raw request body with HMAC-SHA512 using your secret key
 * and sends the hex digest in the x-paystack-signature header.
 */
const isValidPaystackSignature = (rawBody, signature, secret) => {
  if (!rawBody || !signature || !secret) return false;
  const expected = crypto.createHmac("sha512", secret).update(rawBody).digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(String(signature), "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/** Parse a money amount in GHS. Returns null unless it is a positive number with at most 2 decimals. */
const parseAmount = (value) => {
  const amount = typeof value === "string" ? Number(value.trim()) : value;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) return null;
  if (Math.round(amount * 100) !== amount * 100) return null;
  return amount;
};

/** Add or subtract GHS amounts without floating-point drift (works in pesewas). */
const addMoney = (a, b) => Math.round((a || 0) * 100 + b * 100) / 100;

const sendSMS = async (phoneNumber, message) => {
  try {
    const response = await axios.post(
      `https://api.mnotify.com/api/sms/quick?key=${process.env.MNOTIFY_API_KEY}`,
      {
        recipient: [phoneNumber],
        sender: "ASAP",
        message,
        is_schedule: "false",
        schedule_date: "",
      }
    );
    logger.info("SMS response:", response.data);
  } catch (error) {
    logger.error("Error sending SMS:", error.message);
    throw new Error(`Failed to send SMS: ${error.message}`);
  }
};

const createTransferRecipient = async (phonenumber, networkCode, customerName) => {
  try {
    const response = await axios.post(
      `${process.env.PAYSTACK_URL}/transferrecipient`,
      {
        type: "mobile_money",
        name: customerName || "Paystack Transfer",
        account_number: phonenumber,
        bank_code: networkCode,
        currency: "GHS",
      },
      {
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.PAYSTACK_SECRET}`,
        },
      }
    );
    return response.data.data;
  } catch (error) {
    logger.error("Error creating transfer recipient:", error.response?.data || error.message);
    throw new Error(`Failed to create transfer recipient: ${error.message}`);
  }
};

const transferFunds = async (recipientCode, amount, reference) => {
  try {
    const response = await axios.post(
      `${process.env.PAYSTACK_URL}/transfer`,
      {
        source: "balance",
        amount: Math.round(amount * 100), // pesewas
        recipient: recipientCode,
        currency: "GHS",
        reference, // lets Paystack reject accidental duplicates
      },
      {
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${process.env.PAYSTACK_SECRET}`,
        },
      }
    );
    logger.info("Transfer response:", response.data);
    return response.data;
  } catch (error) {
    logger.error("Error transferring funds:", error.response?.data || error.message);
    const wrapped = new Error(`Failed to transfer funds: ${error.message}`);
    // A 4xx from Paystack means the transfer was refused, so no money moved.
    // A timeout or 5xx is ambiguous: the transfer may still have gone through.
    const status = error.response ? error.response.status : null;
    wrapped.definitelyNotSent = status !== null && status >= 400 && status < 500;
    throw wrapped;
  }
};

module.exports = {
  isValidPaystackSignature,
  parseAmount,
  addMoney,
  sendSMS,
  createTransferRecipient,
  transferFunds,
};
