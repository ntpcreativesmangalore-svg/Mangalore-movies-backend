const express = require("express");
const cors = require("cors");
const admin = require("firebase-admin");

const app = express();
app.use(cors());
app.use(express.json());

// 1. Initialize Firebase Admin SDK
if (!admin.apps.length) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (serviceAccount.private_key) {
        serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, "\n");
    }
    admin.initializeApp({
        credential: admin.credential.cert(serviceAccount)
    });
}
const adminDb = admin.firestore();

// Cashfree Credentials from Render Environment Variables
const CASHFREE_APP_ID = process.env.CASHFREE_APP_ID;
const CASHFREE_SECRET_KEY = process.env.CASHFREE_SECRET_KEY;
const CASHFREE_API_VERSION = "2025-01-01";

// Health check route
app.get("/", (req, res) => {
    res.send("Mangalore Movies Backend is Running!");
});

// 2. Create Cashfree Order Route
app.post("/api/create-order", async (req, res) => {
    try {
        const { order_id, order_amount, customer_details, order_meta } = req.body;

        const response = await fetch("https://api.cashfree.com/pg/orders", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "x-client-id": CASHFREE_APP_ID,
                "x-client-secret": CASHFREE_SECRET_KEY,
                "x-api-version": CASHFREE_API_VERSION
            },
            body: JSON.stringify({
                order_id,
                order_amount,
                order_currency: "INR",
                customer_details,
                order_meta
            })
        });

        const data = await response.json();
        return res.status(response.status).json(data);
    } catch (err) {
        console.error("Create order error:", err);
        return res.status(500).json({ message: err.message });
    }
});

// 3. Verify Payment & Activate Premium in Firestore
app.post("/api/verify-payment", async (req, res) => {
    try {
        const { order_id, uid, planType } = req.body;

        if (!order_id || !uid) {
            return res.status(400).json({
                success: false,
                message: "Missing order_id or uid"
            });
        }

        // Verify order status directly with Cashfree Production API
        const cfResponse = await fetch(
            `https://api.cashfree.com/pg/orders/${encodeURIComponent(order_id)}`,
            {
                method: "GET",
                headers: {
                    "x-client-id": CASHFREE_APP_ID,
                    "x-client-secret": CASHFREE_SECRET_KEY,
                    "x-api-version": CASHFREE_API_VERSION
                }
            }
        );

        const orderData = await cfResponse.json();

        if (!cfResponse.ok || orderData.order_status !== "PAID") {
            return res.status(400).json({
                success: false,
                message: `Payment not confirmed yet (Status: ${orderData.order_status || "UNKNOWN"})`
            });
        }

        // Activate Premium in Firestore (Admin SDK bypasses client rules safely)
        await adminDb.collection("users").doc(uid).set(
            {
                status: "active",
                planType: planType || "1_year",
                premiumStart: Date.now(),
                lastOrderId: order_id
            },
            { merge: true }
        );

        return res.json({
            success: true,
            message: "Premium activated successfully"
        });
    } catch (err) {
        console.error("Verify payment error:", err);
        return res.status(500).json({
            success: false,
            message: err.message
        });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});
