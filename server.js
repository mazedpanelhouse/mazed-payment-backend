const express = require("express");
const cors = require("cors");
const fetch = require("node-fetch");
const admin = require("firebase-admin");

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Firebase Admin init using Environment Variable (SERVICE_ACCOUNT_JSON)
if (!process.env.SERVICE_ACCOUNT_JSON) {
  console.error("Missing SERVICE_ACCOUNT_JSON environment variable");
} else {
  const serviceAccount = JSON.parse(process.env.SERVICE_ACCOUNT_JSON);
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    databaseURL: "https://mazed-panel-house-default-rtdb.firebaseio.com"
  });
}

const db = admin.apps.length ? admin.database() : null;

const STORE_ID = process.env.SSLCOMMERZ_STORE_ID || "testbox";
const STORE_PASS = process.env.SSLCOMMERZ_STORE_PASS || "qwerty";
const IS_SANDBOX = (process.env.SSLCOMMERZ_SANDBOX || "true") === "true";

const INIT_URL = IS_SANDBOX
  ? "https://sandbox.sslcommerz.com/gwprocess/v4/api.php"
  : "https://securepay.sslcommerz.com/gwprocess/v4/api.php";

const VALIDATE_URL = IS_SANDBOX
  ? "https://sandbox.sslcommerz.com/validator/api/validationserverAPI.php"
  : "https://securepay.sslcommerz.com/validator/api/validationserverAPI.php";

const FRONTEND_URL = process.env.FRONTEND_URL || "https://mazedpanelhouse.github.io";
const BACKEND_URL = process.env.BACKEND_URL || "";

app.get("/", (req, res) => {
  res.json({ status: "ok", message: "Mazed Panel House Payment Server Running" });
});

// 1. Create Payment Session & Pending Order
app.post("/api/create-payment", async (req, res) => {
  try {
    const { amount, customerName, customerEmail, customerPhone, itemName, userId } = req.body;
    const numericAmount = Number(amount);

    if (!numericAmount || numericAmount <= 0) {
      return res.status(400).json({ error: "Valid amount is required" });
    }

    const tranId = "MP_" + Date.now() + "_" + Math.floor(Math.random() * 1000);
    const baseServerUrl = BACKEND_URL || `${req.protocol}://${req.get("host")}`;

    if (db) {
      await db.ref(`orders/${tranId}`).set({
        tranId,
        userId: userId || "guest",
        itemName: itemName || "Panel Order",
        amount: numericAmount,
        currency: "BDT",
        status: "pending",
        createdAt: new Date().toISOString()
      });
    }

    const params = new URLSearchParams({
      store_id: STORE_ID,
      store_passwd: STORE_PASS,
      total_amount: numericAmount.toFixed(2),
      currency: "BDT",
      tran_id: tranId,
      success_url: `${baseServerUrl}/api/payment/success`,
      fail_url: `${baseServerUrl}/api/payment/fail`,
      cancel_url: `${baseServerUrl}/api/payment/cancel`,
      ipn_url: `${baseServerUrl}/api/payment/ipn`,
      shipping_method: "NO",
      product_name: itemName || "Digital Service",
      product_category: "Gaming/Panel",
      product_profile: "non-physical-goods",
      cus_name: customerName || "Customer",
      cus_email: customerEmail || "customer@example.com",
      cus_add1: "Dhaka",
      cus_city: "Dhaka",
      cus_country: "Bangladesh",
      cus_phone: customerPhone || "01700000000"
    });

    const response = await fetch(INIT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: params.toString()
    });

    const data = await response.json();

    if (data.status === "SUCCESS" && data.GatewayPageURL) {
      return res.json({ gatewayUrl: data.GatewayPageURL, tranId });
    } else {
      return res.status(400).json({ error: "Failed to initiate payment", details: data });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error while creating payment" });
  }
});

async function verifyAndUpdateOrder(tranId, valId) {
  if (!tranId) return { ok: false, reason: "Missing tran_id" };

  let isValid = false;
  let gatewayData = {};

  if (valId) {
    const url = `${VALIDATE_URL}?val_id=${encodeURIComponent(valId)}&store_id=${encodeURIComponent(STORE_ID)}&store_passwd=${encodeURIComponent(STORE_PASS)}&format=json`;
    const vRes = await fetch(url);
    gatewayData = await vRes.json();
    if (gatewayData.status === "VALID" || gatewayData.status === "VALIDATED") {
      isValid = true;
    }
  }

  if (db) {
    const orderSnap = await db.ref(`orders/${tranId}`).once("value");
    const orderData = orderSnap.val();
    const expectedAmount = orderData ? Number(orderData.amount) : null;
    const paidAmount = gatewayData.amount ? Number(gatewayData.amount) : expectedAmount;

    if (isValid && (!expectedAmount || paidAmount >= expectedAmount)) {
      await db.ref(`orders/${tranId}`).update({
        status: "paid",
        valId: valId || null,
        cardType: gatewayData.card_type || null,
        bankTranId: gatewayData.bank_tran_id || null,
        paidAt: new Date().toISOString()
      });
      return { ok: true, status: "paid" };
    }
  }

  return { ok: false, status: "failed" };
}

app.post("/api/payment/success", async (req, res) => {
  const tranId = req.body.tran_id || req.query.tran_id;
  const valId = req.body.val_id || req.query.val_id;
  const result = await verifyAndUpdateOrder(tranId, valId);
  const statusParam = result.ok ? "paid" : "unverified";
  res.redirect(`${FRONTEND_URL}/?payment=${statusParam}&tran_id=${encodeURIComponent(tranId || "")}`);
});

app.post("/api/payment/ipn", async (req, res) => {
  const tranId = req.body.tran_id;
  const valId = req.body.val_id;
  await verifyAndUpdateOrder(tranId, valId);
  res.status(200).send("IPN RECEIVED");
});

app.post("/api/payment/fail", async (req, res) => {
  const tranId = req.body.tran_id || req.query.tran_id;
  if (db && tranId) {
    await db.ref(`orders/${tranId}`).update({ status: "failed", updatedAt: new Date().toISOString() });
  }
  res.redirect(`${FRONTEND_URL}/?payment=failed&tran_id=${encodeURIComponent(tranId || "")}`);
});

app.post("/api/payment/cancel", async (req, res) => {
  const tranId = req.body.tran_id || req.query.tran_id;
  if (db && tranId) {
    await db.ref(`orders/${tranId}`).update({ status: "cancelled", updatedAt: new Date().toISOString() });
  }
  res.redirect(`${FRONTEND_URL}/?payment=cancelled&tran_id=${encodeURIComponent(tranId || "")}`);
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
