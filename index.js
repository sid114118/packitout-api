// Load .env first so process.env values are available everywhere below.
try { require("dotenv").config(); } catch (e) { /* dotenv optional in production */ }

const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const multer = require("multer");
const cloudinary = require("cloudinary").v2;
const fs = require("fs");
const os = require("os");
const csv = require("csvtojson");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const { GoogleGenerativeAI } = require("@google/generative-ai");
const EventEmitter = require('events');
const systemEvents = new EventEmitter();
const { notifySoundbox, notifyParchiSoundbox, getSoundboxClientStatus } = require("./soundboxService");

const genAI = process.env.GEMINI_API_KEY
  ? new GoogleGenerativeAI(process.env.GEMINI_API_KEY)
  : null;

// ==========================================
// 🔥 FIREBASE ADMIN SDK — verifies idTokens from Google + email/password
//                          signin on the frontend (UserAuth.jsx).
// ==========================================
// Two supported configs, in priority order:
//   1. Three separate env vars (recommended for Hostinger / most panels):
//        FIREBASE_PROJECT_ID
//        FIREBASE_CLIENT_EMAIL
//        FIREBASE_PRIVATE_KEY    (paste as-is including \n; we un-escape below)
//   2. Single-blob env var (works for local dev / Vercel / Netlify):
//        FIREBASE_SERVICE_ACCOUNT_JSON   (raw JSON, no surrounding quotes)
// Hostinger's env panel adds a leading '\' before '{' when storing JSON, which
// breaks JSON.parse — hence the 3-var primary path.
let firebaseAdmin = null;
try {
  const admin = require("firebase-admin");

  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  let privateKey = process.env.FIREBASE_PRIVATE_KEY;

  if (projectId && clientEmail && privateKey) {
    // Normalise the private key value defensively. Env panels mangle it in
    // several ways depending on the host:
    //   - wrap the value in extra "..." or '...' quotes
    //   - escape '\n' as the literal 2 chars (\ + n)
    //   - double-escape backslashes (\\n → 4 chars on disk)
    //   - already contain real newlines (multi-line panel)
    privateKey = privateKey.trim();
    if ((privateKey.startsWith('"') && privateKey.endsWith('"')) ||
      (privateKey.startsWith("'") && privateKey.endsWith("'"))) {
      privateKey = privateKey.slice(1, -1);
    }
    // Order matters: collapse double-escape first, then single-escape.
    privateKey = privateKey.replace(/\\\\n/g, "\n").replace(/\\n/g, "\n");

    // Diagnostic log — describes the shape without revealing the value.
    console.log("[firebase-admin] privateKey shape:",
      "len=" + privateKey.length,
      "startsWithBegin=" + privateKey.startsWith("-----BEGIN"),
      "endsWithEnd=" + privateKey.trimEnd().endsWith("-----END PRIVATE KEY-----"),
      "newlineCount=" + (privateKey.match(/\n/g) || []).length,
    );

    firebaseAdmin = admin.initializeApp({
      credential: admin.credential.cert({ projectId, clientEmail, privateKey }),
    });
    console.log("[firebase-admin] initialized (3-var) for project:", projectId);
  } else if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    let raw = String(process.env.FIREBASE_SERVICE_ACCOUNT_JSON).trim();
    // Some panels prepend '\' before the leading '{'. Strip it defensively.
    if (raw.startsWith("\\")) raw = raw.slice(1);
    const serviceAccount = JSON.parse(raw);
    firebaseAdmin = admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    console.log("[firebase-admin] initialized (json-blob) for project:", serviceAccount.project_id);
  } else {
    console.warn("[firebase-admin] No credentials configured (need FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY, or FIREBASE_SERVICE_ACCOUNT_JSON). OAuth routes will 503.");
  }
} catch (e) {
  console.error("[firebase-admin] failed to initialize:", e.message);
}

// Verify a Firebase ID token. Returns decoded claims or throws. Centralized so
// all auth endpoints reject the same way when the SDK isn't configured.
const verifyFirebaseIdToken = async (idToken) => {
  if (!firebaseAdmin) {
    const err = new Error("Firebase Admin not configured on server.");
    err.statusCode = 503;
    throw err;
  }
  if (!idToken || typeof idToken !== "string") {
    const err = new Error("Missing idToken.");
    err.statusCode = 400;
    throw err;
  }
  return await firebaseAdmin.auth().verifyIdToken(idToken);
};

// ==========================================
// 🧰 SMALL FIELD HELPERS (hoisted — used by POST /orders below)
// ==========================================
// Pick only whitelisted keys from a body so callers can't sneak in fields not
// in the schema (e.g. forging status="Picked Up ✅" / paymentStatus="Paid" /
// totalAmount=0 to bypass the trusted-server recompute).
const pickFields = (src, allow) => {
  const out = {};
  for (const k of allow) if (src && Object.prototype.hasOwnProperty.call(src, k)) out[k] = src[k];
  return out;
};
// Accept searchTags either as a CSV string (legacy admin form) or an array.
const normaliseSearchTags = (val) => {
  if (Array.isArray(val)) return val.map(t => String(t).trim()).filter(Boolean);
  if (typeof val === 'string') return val.split(',').map(t => t.trim()).filter(Boolean);
  return undefined;
};
const escapeRegex = (str) => String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ==========================================
// 🧾 PARCHI UPLOAD PACKAGES
// ==========================================
// Cloudinary credentials are required from env. The old hardcoded fallback
// values were committed to the repo and so are considered public — they MUST
// be rotated on the Cloudinary dashboard and the new values set on Hostinger
// as CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET
// before deploying. Until that's done image upload routes will fail loud.
if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) {
  console.error("[Cloudinary] CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET env vars are required. Image uploads will fail until set.");
}
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// File uploads: cap at 8 MB and reject anything that isn't an image. Without
// these, an attacker can POST a 5 GB body to /upload-parchi or /extract-parchi
// and fill /tmp on the Hostinger box.
const IMAGE_MIME_RE = /^image\/(jpe?g|png|webp|heic|heif)$/i;
const imageUploadOpts = {
  dest: os.tmpdir(),
  limits: { fileSize: 8 * 1024 * 1024 }, // 8 MB
  fileFilter: (_req, file, cb) => cb(null, IMAGE_MIME_RE.test(file.mimetype || '')),
};
const upload = multer(imageUploadOpts);
// CSV bulk-upload — keep memory storage but cap at 5 MB.
const memoryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

// Safe wrapper so synchronous unlinkSync calls never throw on a missing path
// (and never block the event loop on cleanup).
const safeUnlink = (p) => { try { if (p) fs.unlinkSync(p); } catch (e) { } };

const app = express();

// CORS allowlist. Set CORS_ORIGINS to a comma-separated list of allowed
// origins (e.g. "https://packitout.app,https://admin.packitout.app"). Defaults
// to "*" for backwards-compatibility during rollout; tighten once the
// production origins are known.
const corsAllowlist = String(process.env.CORS_ORIGINS || '*')
  .split(',').map(s => s.trim()).filter(Boolean);
app.use(cors({
  origin: corsAllowlist.includes('*') ? '*' : corsAllowlist,
  methods: ["GET", "POST", "PATCH", "PUT", "DELETE"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Admin-Token"],
}));

app.use(express.json({ limit: '1mb' }));

const MONGO_URI = process.env.MONGO_URI;
mongoose.connect(MONGO_URI, {
  maxPoolSize: 15,
  serverSelectionTimeoutMS: 5000,
  socketTimeoutMS: 20000,
})
  .then(async () => {
    console.log("✅ DB Connected");

    // ⚡ FIX #1 — Keep-alive ping every 4 minutes so the MongoDB connection
    // pool never goes cold. Without this, the first query after a ~5-min
    // idle period wakes the pool and adds 1–3 s to login / first request.
    setInterval(async () => {
      try { await mongoose.connection.db.admin().ping(); } catch (e) { /* ignore */ }
    }, 4 * 60 * 1000);
    // 🔧 Sync User indexes — the old schema had phone as plain unique (no sparse),
    // which made two email/Google signups (both with phone: null) collide.
    // syncIndexes drops indexes whose definition changed and recreates them
    // from the current schema (phone is now sparse). Idempotent — safe to run
    // on every boot. Wrapped in try/catch so a Mongo permission hiccup never
    // takes the whole API down.
    try {
      const result = await mongoose.model("User").syncIndexes();
      if (Array.isArray(result) && result.length) {
        console.log("✅ User indexes synced — dropped stale:", result);
      } else {
        console.log("✅ User indexes already in sync");
      }
    } catch (e) {
      console.error("⚠️ User.syncIndexes failed:", e.message);
    }
    // ⚡ Compound index sync for orders: ensures { shopId: 1, createdAt: -1 } is built
    try {
      await mongoose.model("Order").syncIndexes();
      console.log("✅ Order indexes in sync ({ shopId: 1, createdAt: -1 })");
    } catch (e) {
      console.error("⚠️ Order.syncIndexes failed:", e.message);
    }
    // 🧹 TTL index sync for Notification: auto-delete notifications after 30 days
    try {
      await mongoose.model("Notification").syncIndexes();
      console.log("✅ Notification indexes in sync (30-day TTL)");
    } catch (e) {
      console.error("⚠️ Notification.syncIndexes failed:", e.message);
    }
    // 📒 Sync KhataTransaction indexes (includes partial unique clientMutationId)
    try {
      await mongoose.model("KhataTransaction").syncIndexes();
      console.log("✅ KhataTransaction indexes in sync");
    } catch (e) {
      console.error("⚠️ KhataTransaction.syncIndexes failed:", e.message);
    }

    // 🔫 One-time idempotent cleanup for the 12 known duplicate-barcode products (6 pairs)
    // and sync of MasterProduct Partial Unique Index on non-empty barcodes.
    try {
      const MasterProductModel = mongoose.model("MasterProduct");
      const KNOWN_DUPLICATE_BARCODE_PAIRS = [
        ["8904063251084", ["6afae580a816ea9a9aaf419d", "6afae580a816ea9a9aaf3072"]],
        ["8901526209637", ["6afae580a816ea9a9aaf31e2", "6afae580a816ea9a9aaf31fe"]],
        ["8904063227928", ["6afae580a816ea9a9aaf3087", "6afae580a816ea9a9aaf3067"]],
        ["8904063251077", ["6afae580a816ea9a9aaf3073", "6afae580a816ea9a9aaf439d"]],
        ["8904109406317", ["6b233ae137549b99e17fdc78", "6b2560c437549b99e181f600"]],
        ["8904109406348", ["6afae580a816ea9a9aaf3189", "6afae580a816ea9a9aaf318b"]],
      ];
      let clearedTotal = 0;
      for (const [bc, ids] of KNOWN_DUPLICATE_BARCODE_PAIRS) {
        const cnt = await MasterProductModel.countDocuments({ barcode: bc });
        if (cnt > 1) {
          const r = await MasterProductModel.updateMany(
            { _id: { $in: ids }, barcode: bc },
            { $set: { barcode: "" } }
          );
          clearedTotal += r.modifiedCount || 0;
        }
      }
      if (clearedTotal > 0) {
        console.log(`🧹 Cleared duplicate barcodes on ${clearedTotal} master products`);
        if (typeof invalidateMasterCatalogCache === "function") invalidateMasterCatalogCache();
      }

      const mpIdxRes = await MasterProductModel.syncIndexes();
      if (Array.isArray(mpIdxRes) && mpIdxRes.length) {
        console.log("✅ MasterProduct indexes synced — dropped stale:", mpIdxRes);
      } else {
        console.log("✅ MasterProduct indexes in sync (partial unique barcode)");
      }
    } catch (e) {
      console.error("⚠️ MasterProduct barcode cleanup / syncIndexes failed:", e.message);
    }
  })
  .catch(err => console.log(err));

// ==========================================
// 🏗️ SCHEMAS
// ==========================================

const shopSchema = new mongoose.Schema({
  name: String,
  ownerName: { type: String, default: "" },
  fullAddress: { type: String, default: "" },
  operatingHours: { type: String, default: "09:00 AM - 10:00 PM" },
  shopImage: { type: String, default: "" },
  phone: { type: String, unique: true },
  // Password hash — select:false so it never leaks via the public GET /shops
  // endpoint, which used to dump every shop's hash in plain text.
  password: { type: String, required: true, select: false },
  pincode: String,
  serviceablePincodes: { type: [String], default: [] },
  isOpen: { type: Boolean, default: true },
  acceptsPreOrders: { type: Boolean, default: true },
  isAcceptingOrders: { type: Boolean, default: true },
  // Pickup location as GeoJSON Point. coordinates are [longitude, latitude]
  // — Mongo's order, NOT the lat/lng order most APIs use. The whole field is
  // unset until the shop taps "Use my current location" in the dashboard, so
  // the 2dsphere index above tolerates missing docs (sparse-by-default).
  location: {
    type: { type: String, enum: ['Point'] },
    coordinates: { type: [Number], default: undefined },
  },
  fssai: { type: String, default: "" },
  gst: { type: String, default: "" },
  gstBillingMode: { type: String, enum: ['NONE', 'REGULAR', 'COMPOSITION'], default: 'NONE' },
  panNumber: { type: String, default: "" },
  upiId: { type: String, default: "" },
  rating: { type: Number, default: 5.0 },
  totalOrdersFulfilled: { type: Number, default: 0 },
  totalReviews: { type: Number, default: 0 },
  canAddMasterProducts: { type: Boolean, default: false },
  canUseBarcodeScanner: { type: Boolean, default: false },
  canReassignBarcode: { type: Boolean, default: false },
  canUseCounterPos: { type: Boolean, default: false },
  canUseCombos: { type: Boolean, default: true },
  canRequestCatalogItems: { type: Boolean, default: true },
  canEditMrp: { type: Boolean, default: true },
  canUseDeliveryStaff: { type: Boolean, default: false },
  coinsRedeemEnabled: { type: Boolean, default: true },
  coinsEarnEnabled: { type: Boolean, default: true },
  deliveryEnabledByAdmin: { type: Boolean, default: false },
  deliveryActive: { type: Boolean, default: false },
  deliveryMinOrder: { type: Number, default: 0 },
  deliveryFee: { type: Number, default: 0 },
  deliveryMaxDistanceKm: { type: Number, default: 3 },
  deliveryEstimatedMins: { type: Number, default: 30 },
  khataLegacySynced: { type: Boolean, default: false },
  inventoryMode: { type: String, enum: ['manual', 'stock_count'], default: 'manual' },
  inventory: [{
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'MasterProduct' },
    sellingPrice: Number,
    purchasePrice: { type: Number, default: 0 },
    stockCount: { type: Number, default: 0 },
    minStockLevel: { type: Number, default: 5 },
    expiryDate: { type: Date, default: null },
    gstRate: { type: Number, default: null },
    hsnCode: { type: String, default: '' },
    inStock: { type: Boolean, default: true },
    isFeatured: { type: Boolean, default: false },
    featuredRank: { type: Number, default: 999 },
    bulkOffer: {
      isActive: { type: Boolean, default: false },
      buyQty: { type: Number, default: 0 },
      offerPrice: { type: Number, default: 0 }
    }
  }],
  localBarcodeCatalog: {
    type: [{
      barcode: { type: String, required: true, trim: true },
      name: { type: String, required: true, trim: true },
      brand: { type: String, default: '', trim: true },
      category: { type: String, default: '', trim: true },
      qnty: { type: String, default: '1 unit', trim: true },
      mrp: { type: Number, default: 0 },
      sellingPrice: { type: Number, default: 0 },
      purchasePrice: { type: Number, default: 0 },
      stockCount: { type: Number, default: 0 },
      minStockLevel: { type: Number, default: 5 },
      expiryDate: { type: Date, default: null },
      gstRate: { type: Number, default: null },
      hsnCode: { type: String, default: '' },
      inStock: { type: Boolean, default: true },
      emoji: { type: String, default: '🛒' },
      createdAt: { type: Date, default: Date.now },
    }],
    default: [],
  },
  posInvoiceConfig: {
    prefix: { type: String, default: 'INV', trim: true },
    fyCode: { type: String, default: '' },
    nextSeq: { type: Number, default: 1 },
  },
  ownerPosPinHash: { type: String, default: '', select: false },
  posStaff: {
    type: [{
      name: { type: String, required: true, trim: true },
      role: { type: String, enum: ['MANAGER', 'CASHIER'], default: 'CASHIER' },
      pinHash: { type: String, default: '', select: false },
      maxDiscountAmount: { type: Number, default: 100 },
      canEditPrice: { type: Boolean, default: false },
      canVoidOrReturn: { type: Boolean, default: false },
      canViewProfit: { type: Boolean, default: false },
      canCloseRegister: { type: Boolean, default: false },
      isActive: { type: Boolean, default: true },
      createdAt: { type: Date, default: Date.now },
    }],
    default: [],
  },
  // 🔐 Session tokens issued at login. Array so the shopkeeper can be logged
  // in on multiple devices; each device's token is independent.
  sessionTokens: {
    type: [{ token: { type: String, index: true }, createdAt: { type: Date, default: Date.now }, _id: false }],
    default: [],
    select: false, // never include in default queries — never want this in client payloads
  },
  deliveryPartners: {
    type: [{
      name: { type: String, required: true, trim: true },
      phone: { type: String, required: true, trim: true },
      pinHash: { type: String, required: true, select: false },
      vehicle: { type: String, default: 'Bike', trim: true },
      isActive: { type: Boolean, default: true },
      createdAt: { type: Date, default: Date.now },
      sessionTokens: {
        type: [{ token: { type: String, index: true }, createdAt: { type: Date, default: Date.now }, _id: false }],
        default: [],
        select: false,
      },
    }],
    default: [],
  },
  combos: [{
    name: String,
    emoji: { type: String, default: '🎁' },
    comboPrice: { type: Number, default: 0 },
    productIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'MasterProduct' }],
    isActive: { type: Boolean, default: true }
  }]
});
shopSchema.index({ pincode: 1 });
shopSchema.index({ serviceablePincodes: 1 });
shopSchema.index({ "sessionTokens.token": 1 });
shopSchema.index({ "deliveryPartners.phone": 1 });
shopSchema.index({ "deliveryPartners.sessionTokens.token": 1 });
// 2dsphere index on the GeoJSON `location` so geo queries are fast. Shops set
// this once via "Use my current location" in the dashboard; without it they
// just don't get a distance shown in the customer's Nearby grid.
shopSchema.index({ location: '2dsphere' });
const Shop = mongoose.model("Shop", shopSchema);

const campaignSchema = new mongoose.Schema({
  title: String,
  subtitle: String,
  bannerColor: { type: String, default: 'linear-gradient(135deg, #1e3a8a 0%, #3b82f6 100%)' },
  emoji: { type: String, default: '🎉' },
  keywords: [String],
  isActive: { type: Boolean, default: true }
});
const Campaign = mongoose.model("Campaign", campaignSchema);

const productRequestSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  shopId: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop' },
  pincode: String,
  productName: String,
  brand: String,
  status: { type: String, default: 'Pending' }
}, { timestamps: true });
const ProductRequest = mongoose.model('ProductRequest', productRequestSchema);

const shopCatalogRequestSchema = new mongoose.Schema({
  shopId: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop', required: true },
  name: { type: String, required: true, trim: true },
  brand: { type: String, default: "", trim: true },
  category: { type: String, default: "", trim: true },
  subCategory: { type: String, default: "", trim: true },
  mrp: { type: Number, required: true },
  qnty: { type: String, default: "", trim: true },
  barcode: { type: String, default: "", trim: true },
  emoji: { type: String, default: "" },
  image: { type: String, default: "" },
  notes: { type: String, default: "" },
  status: { type: String, enum: ['Pending', 'Approved', 'Rejected'], default: 'Pending' },
  rejectionReason: { type: String, default: "" },
  createdMasterProductId: { type: mongoose.Schema.Types.ObjectId, ref: 'MasterProduct' },
  reviewedAt: { type: Date }
}, { timestamps: true });
shopCatalogRequestSchema.index({ status: 1, createdAt: -1 });
shopCatalogRequestSchema.index({ shopId: 1, createdAt: -1 });
shopCatalogRequestSchema.index({ barcode: 1 });
const ShopCatalogRequest = mongoose.model('ShopCatalogRequest', shopCatalogRequestSchema);

const masterProductSchema = new mongoose.Schema({
  name: String, brand: String, category: String, mrp: Number, qnty: String, emoji: String, image: String,
  searchTags: [String], description: { type: String, default: "" }, ingredients: { type: String, default: "" },
  manufacturer: { type: String, default: "" }, manufactureraddress: { type: String, default: "" },
  energy: { type: String, default: "" }, protein: { type: String, default: "" }, carbs: { type: String, default: "" },
  sugar: { type: String, default: "" }, fat: { type: String, default: "" }, isVeg: { type: Boolean, default: true },
  itemGroupId: { type: String, default: "" },
  barcode: { type: String, default: "" },
  originalPosName: { type: String, default: "" },
  section: { type: String, default: "" },
  subCategory: { type: String, default: "" },
  extraCategories: { type: [String], default: [] },
  extraSubCategories: { type: [String], default: [] },
  gstRate: { type: Number, default: null },
  hsnCode: { type: String, default: "" },
  isActive: { type: Boolean, default: true },
  relatedProducts: [{ type: mongoose.Schema.Types.ObjectId, ref: 'MasterProduct' }],
  substitutes: [{ type: mongoose.Schema.Types.ObjectId, ref: 'MasterProduct' }]
});
masterProductSchema.index({ name: 1 });
masterProductSchema.index({ category: 1, name: 1 });
masterProductSchema.index({ brand: 1 });
// Enforce unique barcodes ONLY for non-empty strings so products with barcode: "" remain unlimited
masterProductSchema.index(
  { barcode: 1 },
  {
    unique: true,
    partialFilterExpression: { barcode: { $type: "string", $gt: "" } },
  }
);
// ⚡ FIX #6 — Compound text index so full-text search on name/brand/searchTags
// is handled by MongoDB's B-tree rather than a full collection scan. This
// makes the master catalog search noticeably faster at 1 000 + products.
masterProductSchema.index({ name: 'text', brand: 'text', searchTags: 'text' });
const MasterProduct = mongoose.model("MasterProduct", masterProductSchema);

const SHOP_PRODUCT_POPULATE_SELECT = 'name brand category subCategory extraCategories extraSubCategories mrp qnty emoji image isVeg itemGroupId barcode searchTags gstRate hsnCode';

// Shared duplicate-barcode guard helpers for all MasterProduct write routes
const findBarcodeConflict = async (rawBarcode, excludeProductId = null) => {
  const clean = String(rawBarcode || "").trim();
  if (!clean) return null;
  const query = { barcode: clean };
  if (excludeProductId && mongoose.isValidObjectId(excludeProductId)) {
    query._id = { $ne: excludeProductId };
  }
  return await MasterProduct.findOne(query)
    .select(SHOP_PRODUCT_POPULATE_SELECT)
    .lean();
};

const clearBarcodeFromOtherProducts = async (rawBarcode, excludeProductId = null) => {
  const clean = String(rawBarcode || "").trim();
  if (!clean) return [];
  const query = { barcode: clean };
  if (excludeProductId && mongoose.isValidObjectId(excludeProductId)) {
    query._id = { $ne: excludeProductId };
  }
  const existing = await MasterProduct.find(query).select('_id name qnty barcode').lean();
  if (existing.length > 0) {
    await MasterProduct.updateMany(query, { $set: { barcode: "" } });
  }
  return existing;
};

const normaliseExtraList = (val) => {
  if (!Array.isArray(val)) return undefined;
  return Array.from(new Set(val.map(s => String(s || '').trim()).filter(Boolean)));
};

const sendBarcodeErrorOr500 = async (res, err, attemptedBarcode = "", excludeProductId = null) => {
  if (err && err.code === 11000) {
    const clean = String(attemptedBarcode || "").trim();
    const conflict = clean ? await findBarcodeConflict(clean, excludeProductId).catch(() => null) : null;
    return res.status(409).json({
      error: conflict
        ? `Barcode "${clean}" is already linked to "${conflict.name}"${conflict.qnty ? ` (${conflict.qnty})` : ""}.`
        : `Barcode "${clean || "entered"}" is already linked to another product in the Master Catalog.`,
      ...(conflict ? { existingProduct: conflict } : {}),
    });
  }
  return res.status(500).json({ error: err?.message || "Database error" });
};
const SHOP_FEED_LEAN_PRODUCT_SELECT = 'name brand category subCategory extraCategories extraSubCategories mrp qnty emoji image isVeg itemGroupId';

const shopLeanMenuCache = new Map(); // shopId -> { data, expiresAt, inFlight }
const shopFullMenuCache = new Map(); // shopId -> { data, expiresAt, inFlight }

const invalidateShopLeanMenuCache = (shopId) => {
  if (shopId) {
    shopLeanMenuCache.delete(String(shopId));
    shopFullMenuCache.delete(String(shopId));
  } else {
    shopLeanMenuCache.clear();
    shopFullMenuCache.clear();
  }
};

// Saved address book entry. Each user can keep multiple — Home, Work, etc.
// At most one is `isDefault: true`, enforced in app code (Mongo can't enforce
// "exactly one true" inside a subdoc array without an aggregation guard).
const addressSchema = new mongoose.Schema({
  label: { type: String, default: 'Home' },       // "Home" / "Work" / freeform
  line1: { type: String, default: '' },
  line2: { type: String, default: '' },
  landmark: { type: String, default: '' },
  pincode: { type: String, default: '' },
  phone: { type: String, default: '' },
  latitude: { type: Number, default: null },
  longitude: { type: Number, default: null },
  accuracy: { type: Number, default: null },
  isDefault: { type: Boolean, default: false },
}, { _id: true });

const userSchema = new mongoose.Schema({
  name: String,
  // phone is now optional — new email/Google signups don't have one until the
  // user adds it at checkout via /users/:id/phone. sparse:true so the unique
  // index allows multiple docs with no phone.
  phone: { type: String, unique: true, sparse: true },
  // Email-first identity. sparse:true so legacy phone-only users (email=null)
  // don't collide on the unique index. Stored lowercase to keep lookups normal.
  email: { type: String, unique: true, sparse: true, lowercase: true, trim: true },
  // Firebase uid — the stable cross-provider identifier. Set on first OAuth
  // login. unique+sparse so phone-only legacy users (no firebaseUid yet) coexist.
  firebaseUid: { type: String, unique: true, sparse: true },
  // Which sign-in methods this account has linked. e.g. ["password", "google.com"].
  // Used to decide what to show in UI ("manage sign-in methods").
  authProviders: { type: [String], default: [] },
  // Password hash — select:false so it never leaks via GET /users or
  // /users/:id, which used to return it on every response. Legacy phone+pw
  // users still authenticate via /login; new email users authenticate via
  // Firebase (Firebase stores the hash), so this stays empty for them.
  password: { type: String, select: false },
  // pincode + address kept for backwards-compat (legacy single-address rows
  // and the user's PIN, which still drives serviceable-shop discovery).
  // New saved-address book lives in `addresses` below; the frontend reads
  // from there first and falls back to the legacy field for old users.
  pincode: String, address: String,
  addresses: { type: [addressSchema], default: [] },
  savedBaskets: { type: Array, default: [] },
  coins: { type: Number, default: 0 }, referralCode: { type: String, unique: true },
  referredBy: String, primaryShop: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop' },
  // 🔐 Session tokens — same pattern as Shop.sessionTokens. select:false so they
  // never leak through generic Mongoose responses (admin user list, /users/:id, etc).
  sessionTokens: {
    type: [{ token: { type: String, index: true }, createdAt: { type: Date, default: Date.now }, _id: false }],
    default: [],
    select: false,
  },
});
userSchema.index({ "sessionTokens.token": 1 });
userSchema.index({ "addresses.phone": 1 });
const User = mongoose.model("User", userSchema);

const orderSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  shopId: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop' },
  items: Array, totalAmount: Number, imageUrl: { type: String, default: "" },
  status: { type: String, default: "Pending" },
  // Payment model is now two-method:
  //   'UPI' — customer transfers directly to the shop's UPI ID at checkout.
  //           paymentStatus starts as 'PendingVerification'; the shop confirms
  //           receipt via POST /orders/:id/mark-paid, which flips it to 'Paid'.
  //   'POP' — pay on pickup (cash or in-person UPI at the counter). Stays
  //           'Unpaid' until the shop marks the order Picked Up ✅.
  // Razorpay was removed in favour of direct shop UPI (no gateway = no fees +
  // money lands instantly in the shop's bank).
  paymentMethod: { type: String, enum: ['UPI', 'POP', 'CASH', 'KHATA'], default: 'POP' },
  paymentStatus: { type: String, enum: ['Unpaid', 'PartiallyPaid', 'PendingVerification', 'Paid'], default: 'Unpaid' },
  upiTransactionId: { type: String, default: '', trim: true },
  paidAmount: { type: Number, default: 0 },
  paidVia: { type: String, enum: ['NONE', 'CASH', 'UPI'], default: 'NONE' },
  khataAmount: { type: Number, default: 0 },
  khataSettledAmount: { type: Number, default: 0 },
  khataSnapshot: {
    synced: { type: Boolean, default: false },
    isFirstKhata: { type: Boolean, default: false },
    previousDue: { type: Number, default: 0 },
    paidNow: { type: Number, default: 0 },
    paidVia: { type: String, default: 'NONE' },
    addedDue: { type: Number, default: 0 },
    newTotalDue: { type: Number, default: 0 },
  },
  orderSource: { type: String, enum: ['ONLINE', 'POS', 'PARCHI'], default: 'ONLINE' },
  customerName: { type: String, default: '' },
  customerPhone: { type: String, default: '' },
  mrpTotal: { type: Number, default: 0 },
  discountAmount: { type: Number, default: 0 },
  savingsAmount: { type: Number, default: 0 },
  coinsEarned: { type: Number, default: 0 },
  convertedToOnlineUser: { type: Boolean, default: false },
  isReviewed: { type: Boolean, default: false },
  coinsUsed: { type: Number, default: 0 },
  // Idempotency flag for the loyalty-coin grant at pickup. Set once, never
  // unset. Prevents shops from toggling status back and forth and re-awarding
  // coins, and prevents two concurrent PATCH /orders/:id from both crediting.
  coinsAwarded: { type: Boolean, default: false },
  // Stock deduction / restore tracking for online & parchi orders (Option B:
  // stock deducts when the order is accepted, and restores once if cancelled).
  stockDeducted: { type: Boolean, default: false },
  stockRestored: { type: Boolean, default: false },
  stockDeductedItems: {
    type: [{ productId: String, qty: Number, _id: false }],
    default: [],
  },
  // 🕒 Customer-chosen pickup time, set at checkout. Null when the order is urgent (ASAP).
  pickupTime: { type: Date, default: null },
  isUrgent: { type: Boolean, default: false },
  customerArrivedAt: { type: Date, default: null },
  fulfillmentType: { type: String, enum: ['PICKUP', 'DELIVERY'], default: 'PICKUP' },
  deliveryAddress: {
    label: { type: String, default: 'Home' },
    line1: { type: String, default: '' },
    line2: { type: String, default: '' },
    landmark: { type: String, default: '' },
    pincode: { type: String, default: '' },
    phone: { type: String, default: '' },
    latitude: { type: Number, default: null },
    longitude: { type: Number, default: null },
  },
  deliveryFee: { type: Number, default: 0 },
  deliveryOtp: { type: String, default: '' },
  assignedRiderId: { type: mongoose.Schema.Types.ObjectId, default: null },
  assignedRiderName: { type: String, default: '' },
  assignedRiderPhone: { type: String, default: '' },
  assignedAt: { type: Date, default: null },
  deliveredAt: { type: Date, default: null },
  codSettledWithShop: { type: Boolean, default: false },
  codSettledAt: { type: Date, default: null },
  khataRequest: {
    status: { type: String, enum: ['none', 'pending', 'accepted', 'declined', 'cancelled'], default: 'none' },
    amount: { type: Number, default: 0 },
    requestedAt: { type: Date, default: null },
    respondedAt: { type: Date, default: null },
  },
  adjustedDelta: { type: Number, default: 0 },
  unreadCountUser: { type: Number, default: 0 },
  unreadCountShop: { type: Number, default: 0 },
  statusHistory: {
    type: [{ status: String, at: { type: Date, default: Date.now }, _id: false }],
    default: []
  },
  // 🚨 Escalation tracker for the unresponsive-shop worker.
  // tier: 0=none, 1=loud-push+SMS sent, 2=voice-call placed, 3=auto-cancelled.
  // Persisted so a server restart doesn't re-fire tiers that already went out.
  escalation: {
    tier: { type: Number, default: 0 },
    lastFiredAt: { type: Date, default: null },
  },
  // 🔁 Refund bookkeeping for cancelled orders.
  // Because money now flows directly to the shop's UPI (no gateway), the
  // platform can't push the money back — it can only refund the loyalty
  // coins the customer redeemed. If paymentStatus was 'Paid', `pending=true`
  // tells the shop they owe the customer their UPI amount back manually.
  // coinsRefunded: idempotency flag — once true, the coin refund is never
  // re-issued, no matter how many cancel paths race. Set via an atomic
  // update inside cancelOrderWithRefund().
  refund: {
    pending: { type: Boolean, default: false },
    attemptedAt: { type: Date, default: null },
    coinsRefunded: { type: Boolean, default: false },
  },
  // 📒 Ops call log — admin notes and force-actions taken on this order.
  // Surfaced in the Live Ops tab so successive admins (or later auditing)
  // can see what was already tried.
  opsLog: {
    type: [{
      at: { type: Date, default: Date.now },
      action: { type: String, default: 'note' }, // note | force_accept | force_cancel | ping
      adminName: { type: String, default: 'admin' },
      text: { type: String, default: '' },
      _id: false,
    }],
    default: [],
  },
  clientBillId: { type: String, default: undefined },
  invoiceNumber: { type: String, default: '' },
  cashierName: { type: String, default: '' },
  cashierId: { type: String, default: '' },
  totalCost: { type: Number, default: 0 },
  costedRevenue: { type: Number, default: 0 },
  gstSummary: {
    enabled: { type: Boolean, default: false },
    mode: { type: String, enum: ['NONE', 'REGULAR', 'COMPOSITION'], default: 'NONE' },
    gstin: { type: String, default: '' },
    taxableAmount: { type: Number, default: 0 },
    cgstAmount: { type: Number, default: 0 },
    sgstAmount: { type: Number, default: 0 },
    totalGstAmount: { type: Number, default: 0 },
    slabs: {
      type: [{
        rate: Number,
        taxableAmount: Number,
        cgstAmount: Number,
        sgstAmount: Number,
        totalTax: Number,
        _id: false,
      }],
      default: [],
    },
  },
  posReturn: {
    status: { type: String, enum: ['none', 'partial', 'full', 'void'], default: 'none' },
    returnedAmount: { type: Number, default: 0 },
    refundMode: { type: String, enum: ['NONE', 'CASH', 'UPI', 'KHATA_ADJUST'], default: 'NONE' },
    reason: { type: String, default: '' },
    returnedAt: { type: Date, default: null },
    clientMutationId: { type: String, default: '' },
    returnedItems: {
      type: [{
        productId: String,
        name: String,
        qty: Number,
        unitPrice: Number,
        refundAmount: Number,
        _id: false,
      }],
      default: [],
    },
  },
  createdAt: { type: Date, default: Date.now }
});
orderSchema.index({ userId: 1, createdAt: -1 });
orderSchema.index({ shopId: 1, paymentMethod: 1, createdAt: 1 });
orderSchema.index({ shopId: 1, createdAt: -1 });
orderSchema.index({ assignedRiderId: 1, createdAt: -1 });
orderSchema.index({ shopId: 1, upiTransactionId: 1 }, { sparse: true });
orderSchema.index({ shopId: 1, invoiceNumber: 1 }, { sparse: true });
orderSchema.index(
  { shopId: 1, clientBillId: 1 },
  {
    unique: true,
    partialFilterExpression: { clientBillId: { $type: "string", $gt: "" } },
  }
);
const Order = mongoose.model("Order", orderSchema);

// 📒 STORE KHATA (UDHAAR / CREDIT LEDGER) SCHEMAS
// One KhataAccount per (shopId, customerPhone) pair. Only the shopkeeper can
// add credit via Counter POS or Manual Credit in the Khata Book tab.
const khataAccountSchema = new mongoose.Schema({
  shopId: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop', required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
  customerPhone: { type: String, required: true },
  customerName: { type: String, default: 'Customer' },
  currentBalance: { type: Number, default: 0 },
  totalCreditGiven: { type: Number, default: 0 },
  totalSettled: { type: Number, default: 0 },
  creditLimit: { type: Number, default: 0 }, // 0 = no custom cap
  notes: { type: String, default: '' },
  lastTransactionAt: { type: Date, default: Date.now },
  lastReminderAt: { type: Date, default: null },
}, { timestamps: true });
khataAccountSchema.index({ shopId: 1, customerPhone: 1 }, { unique: true });
khataAccountSchema.index({ shopId: 1, currentBalance: -1, lastTransactionAt: -1 });
const KhataAccount = mongoose.model("KhataAccount", khataAccountSchema);

const khataTransactionSchema = new mongoose.Schema({
  khataAccountId: { type: mongoose.Schema.Types.ObjectId, ref: 'KhataAccount', required: true, index: true },
  shopId: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop', required: true, index: true },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
  customerPhone: { type: String, required: true },
  type: { type: String, enum: ['CREDIT_BILL', 'MANUAL_CREDIT', 'PAYMENT_CASH', 'PAYMENT_UPI', 'RETURN_CREDIT'], required: true },
  amount: { type: Number, required: true },
  balanceBefore: { type: Number, default: 0 },
  balanceAfter: { type: Number, default: 0 },
  orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null },
  paymentMode: { type: String, enum: ['CASH', 'UPI', 'KHATA', 'NONE'], default: 'NONE' },
  verificationStatus: { type: String, enum: ['Confirmed', 'PendingVerification', 'Rejected'], default: 'Confirmed' },
  utrOrRef: { type: String, default: '' },
  note: { type: String, default: '' },
  createdBy: { type: String, enum: ['shop', 'user'], default: 'shop' },
  clientMutationId: { type: String, default: undefined },
  createdAt: { type: Date, default: Date.now },
});
khataTransactionSchema.index({ khataAccountId: 1, createdAt: -1 });
khataTransactionSchema.index({ shopId: 1, verificationStatus: 1, createdAt: -1 });
khataTransactionSchema.index({ orderId: 1 });
khataTransactionSchema.index(
  { shopId: 1, clientMutationId: 1 },
  {
    unique: true,
    partialFilterExpression: { clientMutationId: { $type: "string", $gt: "" } },
  }
);
const KhataTransaction = mongoose.model("KhataTransaction", khataTransactionSchema);

// 🧮 DAY-CLOSE CASH REGISTER (Z-REPORT) & PETTY EXPENSES SCHEMA
const cashRegisterSessionSchema = new mongoose.Schema({
  shopId: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop', required: true, index: true },
  dateKey: { type: String, required: true }, // IST YYYY-MM-DD
  status: { type: String, enum: ['OPEN', 'CLOSED'], default: 'OPEN' },
  openingCash: { type: Number, default: 0 },
  openedAt: { type: Date, default: Date.now },
  openedByCashier: { type: String, default: 'Owner' },
  closedAt: { type: Date, default: null },
  closedByCashier: { type: String, default: '' },
  actualClosingCash: { type: Number, default: null },
  expectedCash: { type: Number, default: 0 },
  cashVariance: { type: Number, default: 0 },
  notes: { type: String, default: '' },
  expenses: {
    type: [{
      title: { type: String, required: true, trim: true },
      category: { type: String, default: 'Misc', trim: true },
      amount: { type: Number, required: true },
      paymentMode: { type: String, enum: ['CASH', 'UPI'], default: 'CASH' },
      createdByCashier: { type: String, default: 'Owner' },
      clientMutationId: { type: String, default: '' },
      createdAt: { type: Date, default: Date.now },
    }],
    default: [],
  },
  closingSummary: {
    type: mongoose.Schema.Types.Mixed,
    default: null,
  },
}, { timestamps: true });
cashRegisterSessionSchema.index({ shopId: 1, dateKey: 1 }, { unique: true });
const CashRegisterSession = mongoose.model("CashRegisterSession", cashRegisterSessionSchema);

// 🚚 WHOLESALER / SUPPLIER & PURCHASE STOCK-IN SCHEMAS (Phase 4A)
const supplierSchema = new mongoose.Schema({
  shopId: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop', required: true, index: true },
  name: { type: String, required: true, trim: true },
  phone: { type: String, default: '', trim: true },
  gstin: { type: String, default: '', trim: true },
  address: { type: String, default: '', trim: true },
  notes: { type: String, default: '', trim: true },
  totalPurchased: { type: Number, default: 0 },
  totalPaid: { type: Number, default: 0 },
  currentBalance: { type: Number, default: 0 },
  lastInvoiceAt: { type: Date, default: null },
  isActive: { type: Boolean, default: true },
}, { timestamps: true });
supplierSchema.index({ shopId: 1, currentBalance: -1, name: 1 });
const Supplier = mongoose.model("Supplier", supplierSchema);

const purchaseInvoiceSchema = new mongoose.Schema({
  shopId: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop', required: true, index: true },
  supplierId: { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier', default: null },
  supplierName: { type: String, default: 'Cash / Walk-in Distributor', trim: true },
  supplierPhone: { type: String, default: '', trim: true },
  invoiceNumber: { type: String, default: '', trim: true },
  invoiceDate: { type: Date, default: Date.now },
  items: {
    type: [{
      productId: String,
      isLocalBarcodeItem: { type: Boolean, default: false },
      name: String,
      qnty: { type: String, default: '' },
      barcode: { type: String, default: '' },
      qty: Number,
      purchasePrice: Number,
      sellingPrice: { type: Number, default: 0 },
      mrp: { type: Number, default: 0 },
      expiryDate: { type: Date, default: null },
      lineTotal: Number,
      _id: false,
    }],
    default: [],
  },
  subtotal: { type: Number, default: 0 },
  discountAmount: { type: Number, default: 0 },
  totalAmount: { type: Number, default: 0 },
  paidAmount: { type: Number, default: 0 },
  balanceAdded: { type: Number, default: 0 },
  paymentMode: { type: String, enum: ['CASH', 'UPI', 'CREDIT'], default: 'CASH' },
  notes: { type: String, default: '' },
  createdByCashier: { type: String, default: 'Owner' },
  clientMutationId: { type: String, default: undefined },
  createdAt: { type: Date, default: Date.now },
});
purchaseInvoiceSchema.index({ shopId: 1, createdAt: -1 });
purchaseInvoiceSchema.index(
  { shopId: 1, clientMutationId: 1 },
  {
    unique: true,
    partialFilterExpression: { clientMutationId: { $type: "string", $gt: "" } },
  }
);
const PurchaseInvoice = mongoose.model("PurchaseInvoice", purchaseInvoiceSchema);

const supplierPaymentSchema = new mongoose.Schema({
  shopId: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop', required: true, index: true },
  supplierId: { type: mongoose.Schema.Types.ObjectId, ref: 'Supplier', required: true, index: true },
  supplierName: { type: String, default: '' },
  amount: { type: Number, required: true },
  paymentMode: { type: String, enum: ['CASH', 'UPI'], default: 'CASH' },
  note: { type: String, default: '' },
  createdByCashier: { type: String, default: 'Owner' },
  clientMutationId: { type: String, default: undefined },
  createdAt: { type: Date, default: Date.now },
});
supplierPaymentSchema.index({ shopId: 1, supplierId: 1, createdAt: -1 });
supplierPaymentSchema.index(
  { shopId: 1, clientMutationId: 1 },
  {
    unique: true,
    partialFilterExpression: { clientMutationId: { $type: "string", $gt: "" } },
  }
);
const SupplierPayment = mongoose.model("SupplierPayment", supplierPaymentSchema);

// 💾 MONTHLY SHOP STATS ROLLUP (Phase 4C — preserves analytics after pruning old bills)
const monthlyShopStatsSchema = new mongoose.Schema({
  shopId: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop', required: true, index: true },
  monthKey: { type: String, required: true }, // YYYY-MM
  posSales: { type: Number, default: 0 },
  onlineSales: { type: Number, default: 0 },
  totalSales: { type: Number, default: 0 },
  billCount: { type: Number, default: 0 },
  posCount: { type: Number, default: 0 },
  onlineCount: { type: Number, default: 0 },
  taxableTotal: { type: Number, default: 0 },
  cgstTotal: { type: Number, default: 0 },
  sgstTotal: { type: Number, default: 0 },
  gstTotal: { type: Number, default: 0 },
  estimatedProfit: { type: Number, default: 0 },
  totalPurchases: { type: Number, default: 0 },
  totalExpenses: { type: Number, default: 0 },
  archivedOrdersCount: { type: Number, default: 0 },
  archivedPurchasesCount: { type: Number, default: 0 },
  archivedRegistersCount: { type: Number, default: 0 },
  lastArchivedAt: { type: Date, default: Date.now },
}, { timestamps: true });
monthlyShopStatsSchema.index({ shopId: 1, monthKey: 1 }, { unique: true });
const MonthlyShopStats = mongoose.model("MonthlyShopStats", monthlyShopStatsSchema);

function hashPosPin(shopId, pin) {
  const clean = String(pin || '').trim();
  if (!clean) return '';
  return crypto.createHash('sha256').update(`${String(shopId)}::pos_pin::${clean}`).digest('hex');
}

function getIstDateObj(date = new Date()) {
  const ms = new Date(date).getTime() + (5.5 * 60 * 60 * 1000);
  return new Date(ms);
}

function getIstDateKey(date = new Date()) {
  const ist = getIstDateObj(date);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const d = String(ist.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getIstDateKeyBounds(dateKey) {
  const clean = /^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || '')) ? String(dateKey) : getIstDateKey();
  const start = new Date(`${clean}T00:00:00.000+05:30`);
  const end = new Date(`${clean}T23:59:59.999+05:30`);
  return { dateKey: clean, start, end };
}

function getIndianFyCode(date = new Date()) {
  const ist = getIstDateObj(date);
  const year = ist.getUTCFullYear();
  const month = ist.getUTCMonth(); // 0=Jan .. 3=Apr
  const fyStart = month >= 3 ? year : year - 1;
  return `${String(fyStart).slice(-2)}-${String(fyStart + 1).slice(-2)}`;
}

async function allocateNextPosInvoiceNumber(shopId, billDate = new Date()) {
  const fyCode = getIndianFyCode(billDate);
  for (let attempt = 0; attempt < 3; attempt++) {
    const bumped = await Shop.findOneAndUpdate(
      { _id: shopId, 'posInvoiceConfig.fyCode': fyCode },
      { $inc: { 'posInvoiceConfig.nextSeq': 1 } },
      { new: false, select: 'posInvoiceConfig' }
    ).lean();

    if (bumped) {
      const prefix = String(bumped.posInvoiceConfig?.prefix || 'INV').trim() || 'INV';
      const seq = Math.max(1, Number(bumped.posInvoiceConfig?.nextSeq || 1));
      return `${prefix}/${fyCode}/${String(seq).padStart(4, '0')}`;
    }

    const shopMeta = await Shop.findById(shopId).select('posInvoiceConfig').lean();
    const prefix = String(shopMeta?.posInvoiceConfig?.prefix || 'INV').trim() || 'INV';
    const rolled = await Shop.findOneAndUpdate(
      { _id: shopId, 'posInvoiceConfig.fyCode': { $ne: fyCode } },
      { $set: { 'posInvoiceConfig.prefix': prefix, 'posInvoiceConfig.fyCode': fyCode, 'posInvoiceConfig.nextSeq': 2 } },
      { new: false, select: '_id' }
    ).lean();

    if (rolled) {
      return `${prefix}/${fyCode}/0001`;
    }
  }
  return `INV/${fyCode}/${String(Date.now()).slice(-4)}`;
}

async function getTodayKhataCollectionsForShop(shopId, dateKey) {
  const { start, end } = getIstDateKeyBounds(dateKey);
  const txs = await KhataTransaction.find({
    shopId,
    type: { $in: ['PAYMENT_CASH', 'PAYMENT_UPI'] },
    verificationStatus: 'Confirmed',
    createdAt: { $gte: start, $lte: end },
  }).select('type amount').lean();

  let cash = 0;
  let upi = 0;
  for (const t of txs) {
    if (t.type === 'PAYMENT_CASH') cash = round2(cash + (Number(t.amount) || 0));
    else if (t.type === 'PAYMENT_UPI') upi = round2(upi + (Number(t.amount) || 0));
  }
  return { cash, upi };
}

// 🧾 SMART CATEGORY GST DEFAULTS & REVERSE MRP-INCLUSIVE TAX CALCULATOR (Phase 4B)
function inferDefaultGstByCategory(category = '', subCategory = '', name = '') {
  const hay = `${category} ${subCategory} ${name}`.toLowerCase();
  if (/(fresh|vegetable|fruit|sabzi|tomato|potato|onion|banana|apple|egg|bread|milk|curd|dahi|paneer loose|salt\b)/i.test(hay)) {
    return { gstRate: 0, hsnCode: '0701' };
  }
  if (/(personal|cosmetic|shampoo|soap|detergent|clean|toilet|toothpaste|brush|deodorant|cream|chocolate|cold drink|cola|soda|pepsi|coke|sprite)/i.test(hay)) {
    return { gstRate: 18, hsnCode: '3401' };
  }
  if (/(biscuit|namkeen|chips|snack|noodle|maggi|beverage|juice|jam|ketchup|sauce|ghee|butter|cheese|paneer)/i.test(hay)) {
    return { gstRate: 12, hsnCode: '2106' };
  }
  if (/(atta|flour|rice|dal|pulse|sugar|tea|coffee|spice|masala|oil|mustard|sunflower|kirana|grocery|staple|dry fruit)/i.test(hay)) {
    return { gstRate: 5, hsnCode: '1006' };
  }
  return { gstRate: 5, hsnCode: '2106' };
}

function resolveItemGstMeta({ itemGstRate, itemHsnCode, masterGstRate, masterHsnCode, category = '', subCategory = '', name = '' }) {
  const fallback = inferDefaultGstByCategory(category, subCategory, name);
  const gstRate = (itemGstRate !== null && itemGstRate !== undefined && itemGstRate !== '' && Number.isFinite(Number(itemGstRate)))
    ? Number(itemGstRate)
    : ((masterGstRate !== null && masterGstRate !== undefined && masterGstRate !== '' && Number.isFinite(Number(masterGstRate)))
      ? Number(masterGstRate)
      : fallback.gstRate);
  const hsnCode = String(itemHsnCode || masterHsnCode || fallback.hsnCode || '').trim().toUpperCase().slice(0, 12);
  return { gstRate: Math.max(0, Math.min(28, gstRate)), hsnCode };
}

function computeInclusiveGstSummary(items = [], finalPayableAmount = 0, gstMode = 'NONE', shopGstin = '') {
  const mode = ['REGULAR', 'COMPOSITION'].includes(String(gstMode || '').toUpperCase())
    ? String(gstMode).toUpperCase()
    : 'NONE';

  if (mode === 'NONE') {
    return { items, gstSummary: { enabled: false, mode: 'NONE', gstin: '', taxableAmount: 0, cgstAmount: 0, sgstAmount: 0, totalGstAmount: 0, slabs: [] } };
  }
  if (mode === 'COMPOSITION') {
    return {
      items,
      gstSummary: {
        enabled: true,
        mode: 'COMPOSITION',
        gstin: String(shopGstin || '').trim(),
        taxableAmount: round2(finalPayableAmount),
        cgstAmount: 0,
        sgstAmount: 0,
        totalGstAmount: 0,
        slabs: [],
      },
    };
  }

  const grossSum = items.reduce((s, it) => s + round2((Number(it.price ?? it.sellingPrice ?? 0)) * (Number(it.qty) || 1)), 0);
  const ratio = grossSum > 0 ? Math.max(0, Number(finalPayableAmount) / grossSum) : 1;

  let taxableTotal = 0;
  let cgstTotal = 0;
  let sgstTotal = 0;
  let allocatedRunning = 0;
  const slabMap = new Map();

  const enrichedItems = items.map((it, idx) => {
    const lineGross = round2((Number(it.price ?? it.sellingPrice ?? 0)) * (Number(it.qty) || 1));
    const isLast = idx === items.length - 1;
    const netLine = isLast
      ? Math.max(0, round2(Number(finalPayableAmount) - allocatedRunning))
      : round2(lineGross * ratio);
    if (!isLast) allocatedRunning = round2(allocatedRunning + netLine);

    const rate = Math.max(0, Number(it.gstRate) || 0);
    const hsnCode = String(it.hsnCode || '').trim();
    const taxable = rate > 0 ? round2(netLine / (1 + rate / 100)) : netLine;
    const totalTax = round2(netLine - taxable);
    const cgst = round2(totalTax / 2);
    const sgst = round2(totalTax - cgst);

    taxableTotal = round2(taxableTotal + taxable);
    cgstTotal = round2(cgstTotal + cgst);
    sgstTotal = round2(sgstTotal + sgst);

    const existingSlab = slabMap.get(rate) || { rate, taxableAmount: 0, cgstAmount: 0, sgstAmount: 0, totalTax: 0 };
    existingSlab.taxableAmount = round2(existingSlab.taxableAmount + taxable);
    existingSlab.cgstAmount = round2(existingSlab.cgstAmount + cgst);
    existingSlab.sgstAmount = round2(existingSlab.sgstAmount + sgst);
    existingSlab.totalTax = round2(existingSlab.totalTax + totalTax);
    slabMap.set(rate, existingSlab);

    return {
      ...it,
      gstRate: rate,
      hsnCode,
      taxableAmount: taxable,
      cgstAmount: cgst,
      sgstAmount: sgst,
    };
  });

  const slabs = Array.from(slabMap.values()).sort((a, b) => a.rate - b.rate);
  return {
    items: enrichedItems,
    gstSummary: {
      enabled: true,
      mode: 'REGULAR',
      gstin: String(shopGstin || '').trim(),
      taxableAmount: taxableTotal,
      cgstAmount: cgstTotal,
      sgstAmount: sgstTotal,
      totalGstAmount: round2(cgstTotal + sgstTotal),
      slabs,
    },
  };
}

// 💬 In-App WhatsApp-Style "Shop Chat & Quick Replacement" Message Schema
const orderMessageSchema = new mongoose.Schema({
  orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true, index: true },
  senderRole: { type: String, enum: ['user', 'shop', 'system'], required: true },
  senderName: { type: String, default: '' },
  text: { type: String, default: '' },
  imageUrl: { type: String, default: '' },
  proposal: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  },
  readByUser: { type: Boolean, default: false },
  readByShop: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now, index: true }
});
orderMessageSchema.index({ orderId: 1, createdAt: 1 });
const OrderMessage = mongoose.model("OrderMessage", orderMessageSchema);

// Parchi (handwritten shopping list). Status lifecycle:
//   'pending'   — uploaded by customer, awaiting shop quote
//   'quoted'    — shop has built a bill and sent it; customer is choosing payment
//   'accepted'  — customer accepted via UPI or pay-on-pickup; order created
//   'processed' — legacy terminal state from before the bill flow existed
//   'cancelled' — explicitly closed without becoming an order
// The bill embeds the shop's UPI ID at quote time so a later edit to the
// shop's profile doesn't retroactively change what the customer paid against.
const parchiBillItemSchema = new mongoose.Schema({
  productId: { type: mongoose.Schema.Types.ObjectId, ref: 'MasterProduct', default: null },
  name: { type: String, default: '' },
  qty: { type: Number, default: 1 },
  price: { type: Number, default: 0 },
  image: { type: String, default: '' },
  emoji: { type: String, default: '' },
}, { _id: false });

const parchiSchema = new mongoose.Schema({
  userId: String, shopId: String, customerName: String, imageUrl: String,
  status: { type: String, default: 'pending' },
  bill: {
    items: { type: [parchiBillItemSchema], default: [] },
    totalAmount: { type: Number, default: 0 },
    sentAt: { type: Date, default: null },
    shopUpiId: { type: String, default: '' },
    shopName: { type: String, default: '' },
  },
  acceptedPaymentMethod: { type: String, default: '' }, // 'UPI' | 'POP'
  orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null },
  createdAt: { type: Date, default: Date.now },
});
parchiSchema.index({ shopId: 1, status: 1, createdAt: -1 });
parchiSchema.index({ userId: 1, status: 1, createdAt: -1 });
parchiSchema.index({ status: 1, createdAt: -1 });
const Parchi = mongoose.model("Parchi", parchiSchema);

const notificationSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  shopId: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop', default: null },
  title: String, message: String, isRead: { type: Boolean, default: false },
  // orderId lets the frontend deep-link to the related order on tap.
  // type drives the icon (order_placed | order_ready | order_delivered |
  // order_cancelled | new_order | promo | system). Default 'order' for legacy rows.
  orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', default: null },
  type: { type: String, default: 'order' },
  createdAt: { type: Date, default: Date.now }
});
notificationSchema.index({ userId: 1, createdAt: -1 });
notificationSchema.index({ shopId: 1, createdAt: -1 });
notificationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });

// Automatically push SSE events when a notification is created
notificationSchema.post('save', function (doc) {
  if (doc.shopId) systemEvents.emit('notify_shop', String(doc.shopId), 'new_notification');
  if (doc.userId) systemEvents.emit('notify_user', String(doc.userId), 'new_notification');
});
const Notification = mongoose.model("Notification", notificationSchema);

// 🌟 REVIEW SCHEMA
const reviewSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  userName: { type: String, required: true },
  targetId: { type: mongoose.Schema.Types.ObjectId, required: true },
  targetType: { type: String, enum: ['shop', 'product'], required: true },
  rating: { type: Number, required: true, min: 1, max: 5 },
  comment: { type: String, default: '' },
  orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order', required: true }
}, { timestamps: true });

reviewSchema.index({ targetId: 1, targetType: 1 });
const Review = mongoose.model("Review", reviewSchema);

// 📣 COMPLAINT SCHEMA
// Customers file complaints from their profile. targetType decides who sees it:
//   - 'shop'/'item' with a shopId → visible to admin + that shop
//   - 'app' or untargeted → admin only
// Replies are an embedded thread — admin and shop both write into the same
// array so the customer sees one unified conversation.
const complaintReplySchema = new mongoose.Schema({
  authorType: { type: String, enum: ['shop', 'admin'], required: true },
  authorName: { type: String, default: '' },
  message: { type: String, required: true, maxlength: 2000 },
  createdAt: { type: Date, default: Date.now },
}, { _id: true });

const complaintSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  userName: { type: String, default: 'Customer' },
  userPhone: { type: String, default: '' },
  targetType: { type: String, enum: ['shop', 'item', 'app'], required: true },
  shopId: { type: mongoose.Schema.Types.ObjectId, ref: 'Shop', default: null },
  itemName: { type: String, default: '' },
  message: { type: String, required: true, maxlength: 2000 },
  status: { type: String, enum: ['open', 'reviewed', 'resolved'], default: 'open' },
  replies: { type: [complaintReplySchema], default: [] },
}, { timestamps: true });

complaintSchema.index({ status: 1, createdAt: -1 });
complaintSchema.index({ shopId: 1, createdAt: -1 });
complaintSchema.index({ userId: 1, createdAt: -1 });
const Complaint = mongoose.model("Complaint", complaintSchema);

// 🔐 OTP REQUEST SCHEMA
// expiresAt has a TTL index so Mongo auto-deletes stale OTPs.
const otpRequestSchema = new mongoose.Schema({
  phone: { type: String, required: true, index: true },
  otp: { type: String, required: true },
  purpose: { type: String, enum: ['register', 'login', 'reset'], default: 'register' },
  attempts: { type: Number, default: 0 },
  verified: { type: Boolean, default: false },
  consumed: { type: Boolean, default: false },
  expiresAt: { type: Date, required: true },
  createdAt: { type: Date, default: Date.now },
});
otpRequestSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
const OtpRequest = mongoose.model("OtpRequest", otpRequestSchema);

// 🔎 MISSED SEARCH SCHEMA
// One row per unique lowercased term. Count increments every time the
// catalog returns zero results for that term. Pincodes/userIds are kept
// as sets so admin sees who/where the demand is coming from.
const missedSearchSchema = new mongoose.Schema({
  term: { type: String, required: true, unique: true, lowercase: true, trim: true, index: true },
  count: { type: Number, default: 1 },
  pincodes: { type: [String], default: [] },
  userIds: { type: [String], default: [] },
  resolved: { type: Boolean, default: false, index: true },
  lastSearchedAt: { type: Date, default: Date.now },
  createdAt: { type: Date, default: Date.now },
});
missedSearchSchema.index({ resolved: 1, count: -1, lastSearchedAt: -1 });
const MissedSearch = mongoose.model("MissedSearch", missedSearchSchema);

// 🎯 RANKING CONFIG (singleton)
// One document gates ALL admin ranking control. `enabled=false` means the
// app behaves like the default sort. `brandOrder` is a lowercased,
// ordered list — products of brand at index 0 surface first.
const rankingConfigSchema = new mongoose.Schema({
  singleton: { type: String, default: 'main', unique: true, index: true },
  enabled: { type: Boolean, default: false },
  brandOrder: { type: [String], default: [] },
  updatedAt: { type: Date, default: Date.now },
});
const RankingConfig = mongoose.model("RankingConfig", rankingConfigSchema);

// 🪙 COIN CONFIG (singleton)
// Controls global loyalty coin earning, redemption rates, caps, and bonuses.
const coinConfigSchema = new mongoose.Schema({
  singleton: { type: String, default: 'main', unique: true, index: true },
  enabled: { type: Boolean, default: true },
  coinsPerRupee: { type: Number, default: 10 },
  maxDiscountPercent: { type: Number, default: 10 },
  minOrderToRedeem: { type: Number, default: 0 },
  onlineEarnRupeesPerCoin: { type: Number, default: 10 },
  minOrderToEarn: { type: Number, default: 0 },
  posEarnRupeesPerCoin: { type: Number, default: 20 },
  posMinEarnCoins: { type: Number, default: 2 },
  posWelcomeBonus: { type: Number, default: 10 },
  referralBonusCoins: { type: Number, default: 50 },
  updatedAt: { type: Date, default: Date.now },
});
const CoinConfig = mongoose.model("CoinConfig", coinConfigSchema);

const DEFAULT_COIN_CONFIG = {
  enabled: true,
  coinsPerRupee: 10,
  maxDiscountPercent: 10,
  minOrderToRedeem: 0,
  onlineEarnRupeesPerCoin: 10,
  minOrderToEarn: 0,
  posEarnRupeesPerCoin: 20,
  posMinEarnCoins: 2,
  posWelcomeBonus: 10,
  referralBonusCoins: 50,
};

const normalizeCoinConfig = (raw = {}) => {
  const num = (v, def, min = 0, max = 100000) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, n));
  };
  return {
    enabled: raw.enabled !== false,
    coinsPerRupee: num(raw.coinsPerRupee, DEFAULT_COIN_CONFIG.coinsPerRupee, 1, 1000),
    maxDiscountPercent: num(raw.maxDiscountPercent, DEFAULT_COIN_CONFIG.maxDiscountPercent, 0, 100),
    minOrderToRedeem: num(raw.minOrderToRedeem, DEFAULT_COIN_CONFIG.minOrderToRedeem, 0, 100000),
    onlineEarnRupeesPerCoin: num(raw.onlineEarnRupeesPerCoin, DEFAULT_COIN_CONFIG.onlineEarnRupeesPerCoin, 1, 10000),
    minOrderToEarn: num(raw.minOrderToEarn, DEFAULT_COIN_CONFIG.minOrderToEarn, 0, 100000),
    posEarnRupeesPerCoin: num(raw.posEarnRupeesPerCoin, DEFAULT_COIN_CONFIG.posEarnRupeesPerCoin, 1, 10000),
    posMinEarnCoins: Math.floor(num(raw.posMinEarnCoins, DEFAULT_COIN_CONFIG.posMinEarnCoins, 0, 1000)),
    posWelcomeBonus: Math.floor(num(raw.posWelcomeBonus, DEFAULT_COIN_CONFIG.posWelcomeBonus, 0, 10000)),
    referralBonusCoins: Math.floor(num(raw.referralBonusCoins, DEFAULT_COIN_CONFIG.referralBonusCoins, 0, 10000)),
    updatedAt: raw.updatedAt || new Date(),
  };
};

let coinConfigCache = { data: null, expiresAt: 0 };
const getCoinConfig = async () => {
  if (coinConfigCache.data && Date.now() < coinConfigCache.expiresAt) {
    return coinConfigCache.data;
  }
  let doc = await CoinConfig.findOne({ singleton: 'main' }).lean();
  if (!doc) {
    doc = await CoinConfig.create({ singleton: 'main', ...DEFAULT_COIN_CONFIG });
    doc = doc.toObject();
  }
  const normalized = normalizeCoinConfig(doc);
  coinConfigCache = { data: normalized, expiresAt: Date.now() + 60 * 1000 };
  return normalized;
};

const computeCoinRedemption = (subtotal, requestedCoins, coinConfig, shop) => {
  const safeSubtotal = Math.max(0, Number(subtotal) || 0);
  if (!coinConfig?.enabled || shop?.coinsRedeemEnabled === false || safeSubtotal < (coinConfig.minOrderToRedeem || 0)) {
    return { actualCoinsUsed: 0, coinDiscount: 0 };
  }
  const maxDiscountAllowed = safeSubtotal * ((coinConfig.maxDiscountPercent || 0) / 100);
  const maxCoinsConsumable = Math.floor(maxDiscountAllowed * (coinConfig.coinsPerRupee || 10));
  const safeReq = Math.max(0, Math.floor(Number(requestedCoins) || 0));
  const actualCoinsUsed = Math.min(safeReq, maxCoinsConsumable);
  const coinDiscount = Number((actualCoinsUsed / (coinConfig.coinsPerRupee || 10)).toFixed(2));
  return { actualCoinsUsed, coinDiscount };
};

const computeOnlineEarnedCoins = (orderTotal, coinConfig, shop) => {
  const safeTotal = Math.max(0, Number(orderTotal) || 0);
  if (!coinConfig?.enabled || shop?.coinsEarnEnabled === false || safeTotal < (coinConfig.minOrderToEarn || 0)) {
    return 0;
  }
  return Math.floor(safeTotal / (coinConfig.onlineEarnRupeesPerCoin || 10));
};

const computePosEarnedCoins = (finalTotal, coinConfig, shop, isNewCustomer) => {
  const safeTotal = Math.max(0, Number(finalTotal) || 0);
  if (!coinConfig?.enabled || shop?.coinsEarnEnabled === false) {
    return 0;
  }
  let baseEarned = 0;
  if (safeTotal >= (coinConfig.minOrderToEarn || 0)) {
    const rate = coinConfig.posEarnRupeesPerCoin || 20;
    const minCoins = coinConfig.posMinEarnCoins ?? 2;
    baseEarned = safeTotal >= rate
      ? Math.max(minCoins, Math.floor(safeTotal / rate))
      : (minCoins > 0 ? 1 : 0);
  }
  const welcomeBonus = isNewCustomer ? (coinConfig.posWelcomeBonus || 0) : 0;
  return baseEarned + welcomeBonus;
};

// 🛒 SHARED BASKETS
const sharedBasketSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  name: { type: String, required: true },
  emoji: String,
  items: { type: Array, required: true },
  createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 30 } // Auto-delete after 30 days
});
const SharedBasket = mongoose.model("SharedBasket", sharedBasketSchema);

// ==========================================
// 🔐 AUTH VALIDATORS, RATE LIMIT, OTP HELPER
// ==========================================
const validatePhone = (phone) => /^[6-9]\d{9}$/.test(String(phone || "").trim());
const cleanIndianPhone = (raw) => {
  if (!raw) return "";
  let digits = String(raw).replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  return digits.slice(-10);
};
const validatePincode = (pincode) => /^\d{6}$/.test(String(pincode || "").trim());
const validatePassword = (password) => typeof password === 'string' && password.length >= 6;

// Lightweight in-memory rate limiter — keyed by IP + route bucket. Drops the
// oldest hits outside the window so a steady stream of allowed requests doesn't
// keep them tagged as rate-limited forever. Single-process only; behind a load
// balancer we'd switch to Redis. Routes call rateLimit('bucket', max, windowMs).
const rateLimitBuckets = new Map(); // key -> [timestamps]
const rateLimit = (bucket, max, windowMs) => (req, res, next) => {
  const ip = (req.headers['x-forwarded-for']?.toString().split(',')[0] || req.ip || req.connection?.remoteAddress || 'unknown').trim();
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  const past = (rateLimitBuckets.get(key) || []).filter(t => now - t < windowMs);
  if (past.length >= max) {
    return res.status(429).json({ error: "Too many requests. Please slow down." });
  }
  past.push(now);
  rateLimitBuckets.set(key, past);
  next();
};

// Treat any password starting with $2a$/$2b$/$2y$ as a bcrypt hash. Otherwise plaintext (legacy).
const looksHashed = (pwd) => typeof pwd === 'string' && /^\$2[aby]\$/.test(pwd);

// In-memory OTP send rate limiter: 3 sends per phone per 15 minutes.
// Single-process only — swap to Redis if you scale horizontally.
const OTP_RATE_WINDOW_MS = 15 * 60 * 1000;
const OTP_RATE_MAX = 3;
const otpSendLog = new Map(); // phone -> [timestamps]
const checkOtpRateLimit = (phone) => {
  const now = Date.now();
  const past = (otpSendLog.get(phone) || []).filter(t => now - t < OTP_RATE_WINDOW_MS);
  if (past.length >= OTP_RATE_MAX) return false;
  past.push(now);
  otpSendLog.set(phone, past);
  return true;
};

// Periodically clean up stale entries in rate limiters to prevent memory leaks
setInterval(() => {
  const now = Date.now();
  // Clean up general rate limits (assuming max window is 10 mins, using 1 hour to be safe)
  for (const [key, timestamps] of rateLimitBuckets.entries()) {
    const valid = timestamps.filter(t => now - t < 60 * 60 * 1000);
    if (valid.length === 0) rateLimitBuckets.delete(key);
    else rateLimitBuckets.set(key, valid);
  }
  // Clean up OTP logs
  for (const [phone, timestamps] of otpSendLog.entries()) {
    const valid = timestamps.filter(t => now - t < OTP_RATE_WINDOW_MS);
    if (valid.length === 0) otpSendLog.delete(phone);
    else otpSendLog.set(phone, valid);
  }
}, 15 * 60 * 1000); // Run every 15 minutes

// ==========================================
// 🔐 SESSION TOKENS (User + Shop) and route guards
// ==========================================
// Pattern: random 32-byte hex token pushed onto User/Shop.sessionTokens at
// login. Every mutating route that needs to know "is this really the shop /
// the user it claims to be?" goes through requireShop / requireUser, which
// matches the bearer token to a doc and attaches it to req.
const issueSessionToken = async (Model, docId) => {
  const token = crypto.randomBytes(32).toString('hex');
  await Model.updateOne(
    { _id: docId },
    { $push: { sessionTokens: { $each: [{ token, createdAt: new Date() }], $slice: -10 } } }
  );
  return token;
};

const extractBearer = (req) => {
  const auth = req.headers.authorization || req.headers.Authorization || '';
  if (typeof auth !== 'string') return '';
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
};

const requireShop = async (req, res, next) => {
  try {
    const token = extractBearer(req);
    if (!token) return res.status(401).json({ error: "Missing shop session token" });
    // sessionTokens has select:false in the schema — must opt in explicitly.
    // ⚡ PERFORMANCE: Exclude heavy inventory & combos arrays so auth validation
    // doesn't load and deserialize megabytes of BSON on every single API call!
    const shop = await Shop.findOne({ "sessionTokens.token": token }).select('-inventory -combos +sessionTokens').lean();
    if (!shop) return res.status(401).json({ error: "Invalid or expired session" });
    req.shop = shop;
    next();
  } catch (err) { res.status(500).json({ error: err.message }); }
};

const requireUser = async (req, res, next) => {
  try {
    const token = extractBearer(req);
    if (!token) return res.status(401).json({ error: "Missing user session token" });
    const user = await User.findOne({ "sessionTokens.token": token }).select('+sessionTokens').lean();
    if (!user) return res.status(401).json({ error: "Invalid or expired session" });
    req.user = user;
    next();
  } catch (err) { res.status(500).json({ error: err.message }); }
};

// Strip private auth fields from embedded rider objects before returning JSON.
const sanitizeRider = (partner) => {
  if (!partner) return null;
  return {
    _id: partner._id,
    name: partner.name,
    phone: partner.phone,
    vehicle: partner.vehicle || 'Bike',
    isActive: partner.isActive !== false,
    createdAt: partner.createdAt,
  };
};

// IST (UTC+5:30) midnight boundary so "Today" cash & delivery counts match local Indian business day.
const getIstDayBounds = (date = new Date()) => {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(date.getTime() + IST_OFFSET_MS);
  const startUtcMs = Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate()) - IST_OFFSET_MS;
  return {
    start: new Date(startUtcMs),
    end: new Date(startUtcMs + 24 * 60 * 60 * 1000),
  };
};

// Safe sibling-field projection so MongoDB never sees a parent/child path collision with select:false subfields.
const RIDER_SUBDOC_FIELDS = 'deliveryPartners._id deliveryPartners.name deliveryPartners.phone deliveryPartners.vehicle deliveryPartners.isActive deliveryPartners.createdAt';

// Delivery Rider auth: resolves bearer token against Shop.deliveryPartners[].sessionTokens
const requireRider = async (req, res, next) => {
  try {
    const token = extractBearer(req);
    if (!token) return res.status(401).json({ error: "Missing rider session token" });
    const shop = await Shop.findOne({ "deliveryPartners.sessionTokens.token": token })
      .select(`name phone fullAddress pincode location canUseDeliveryStaff deliveryEnabledByAdmin deliveryActive ${RIDER_SUBDOC_FIELDS} +deliveryPartners.sessionTokens`)
      .lean();
    if (!shop) return res.status(401).json({ error: "Invalid or expired rider session" });
    const rider = (shop.deliveryPartners || []).find(p =>
      Array.isArray(p.sessionTokens) && p.sessionTokens.some(st => st.token === token)
    );
    if (!rider) return res.status(401).json({ error: "Invalid or expired rider session" });
    if (rider.isActive === false) {
      return res.status(403).json({ error: "Your rider account has been paused by the shop." });
    }
    if (!shop.canUseDeliveryStaff) {
      return res.status(403).json({ error: "Delivery Staff access is not enabled for this shop by Admin." });
    }
    req.shop = shop;
    req.rider = sanitizeRider(rider);
    next();
  } catch (err) { res.status(500).json({ error: err.message }); }
};

// 🔐 Dual-role guard for Order Chat & Quick Replacement.
// Verifies bearer token against either User or Shop, ensures the caller is
// genuinely either the customer who placed the order or the shop that received it.
const requireOrderParty = async (req, res, next) => {
  try {
    const token = extractBearer(req);
    if (!token) return res.status(401).json({ error: "Missing session token" });
    const orderId = req.params.id;
    if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ error: "Invalid order ID" });
    }
    const order = await Order.findById(orderId).populate('shopId', 'name phone').populate('userId', 'name phone');
    if (!order) return res.status(404).json({ error: "Order not found" });

    // 1. Check if caller is the Customer
    const user = await User.findOne({ "sessionTokens.token": token }).select('+sessionTokens');
    const orderUserId = (order.userId?._id || order.userId || '').toString();
    if (user && orderUserId === user._id.toString()) {
      req.user = user;
      req.order = order;
      req.partyRole = 'user';
      req.partyName = user.name || 'Customer';
      return next();
    }

    // 2. Check if caller is the Shopkeeper
    const shop = await Shop.findOne({ "sessionTokens.token": token }).select('-inventory -combos +sessionTokens');
    const orderShopId = (order.shopId?._id || order.shopId || '').toString();
    if (shop && orderShopId === shop._id.toString()) {
      req.shop = shop;
      req.order = order;
      req.partyRole = 'shop';
      req.partyName = shop.name || 'Shopkeeper';
      return next();
    }

    return res.status(403).json({ error: "Not authorized for this order" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};


// ==========================================
// 🛡️ ADMIN TOKEN GUARD
// ==========================================
// Set ADMIN_TOKEN on Hostinger (any long random string — e.g. 64 hex chars).
// Admin frontend sends it in X-Admin-Token on every /admin/* and destructive
// route. If unset on the server, all admin routes refuse with 503 so a
// mis-configured deploy fails loud instead of silently allowing everyone.
const requireAdmin = (req, res, next) => {
  const expected = process.env.ADMIN_TOKEN;
  if (!expected) return res.status(503).json({ error: "Admin token not configured on server. Set ADMIN_TOKEN env var." });
  const provided = req.headers['x-admin-token'] || req.headers['X-Admin-Token'];
  if (!provided || typeof provided !== 'string' || provided !== expected) {
    return res.status(401).json({ error: "Admin token missing or invalid" });
  }
  next();
};

// POST /admin/login — frontend exchange. AdminLogin sends { password }; if it
// matches ADMIN_PASSWORD env, server hands back ADMIN_TOKEN which the
// dashboard stores in localStorage and sends as X-Admin-Token on every call.
// Until both env vars are set on Hostinger, every admin route is locked.
app.post("/admin/login", rateLimit('admin-login', 10, 15 * 60 * 1000), express.json(), (req, res) => {
  const expectedPw = process.env.ADMIN_PASSWORD;
  const token = process.env.ADMIN_TOKEN;
  if (!expectedPw || !token) {
    return res.status(503).json({ error: "Admin auth not configured. Set ADMIN_PASSWORD and ADMIN_TOKEN on the server." });
  }
  const given = String(req.body?.password || "");
  if (given !== expectedPw) return res.status(401).json({ error: "Invalid admin password" });
  res.json({ token });
});

const SMS_PROVIDER_CONFIGURED = false; // Wire to MSG91/Firebase later by flipping this on env var.
const sendOtpSms = async (phone, otp) => {
  // Dev mode: log only. In production, replace with provider call (MSG91/Firebase/Twilio).
  console.log(`[OTP][DEV] phone=${phone} otp=${otp} (no SMS provider configured — would have sent in production)`);
  return { delivered: false, devMode: true };
};

// ==========================================
// 📞 ESCALATION CHANNELS (STUBBED — wire providers when credentials arrive)
// ==========================================
// All three helpers log-only today and return {stubMode: true}. The escalation
// worker calls them regardless so the flow is exercised end-to-end; wiring a
// real provider is a single-function change per channel.
//
// SMS (MSG91 / Gupshup / Twilio): set MSG91_AUTH_KEY env, flip the flag.
// Voice (Exotel / Knowlarity / Twilio Voice): set EXOTEL_SID + token, flip the flag.
// Money refunds are NOT auto-issued — payment now flows directly to the shop's
// UPI ID with no platform gateway, so only the shop can return the cash. The
// cancellation path just flags `order.refund.pending=true` so the shop knows.
const ESCALATION_SMS_CONFIGURED = false;
const ESCALATION_VOICE_CONFIGURED = false;

const sendSmsToPhone = async (phone, message) => {
  if (!ESCALATION_SMS_CONFIGURED) {
    console.log(`[ESCALATION-SMS][STUB] to=${phone} msg="${message}"`);
    return { delivered: false, stubMode: true };
  }
  // TODO: provider call goes here.
  return { delivered: false, stubMode: true };
};

const placeVoiceCallToPhone = async (phone, message) => {
  if (!ESCALATION_VOICE_CONFIGURED) {
    console.log(`[ESCALATION-VOICE][STUB] to=${phone} script="${message}"`);
    return { delivered: false, stubMode: true };
  }
  // TODO: provider call goes here (TTS script or pre-recorded clip URL).
  return { delivered: false, stubMode: true };
};

// ==========================================
// 📣 ORDER NOTIFICATION COPY
// ==========================================
// Maps an order status (the exact string the shop dashboard saves) to friendly
// title + body + type used for both the in-app bell and the OneSignal push.
// Keeping the mapping in one place so message wording stays consistent.
const orderNotificationFor = (status, shortId) => {
  const id = shortId ? `#${shortId}` : '';
  const s = String(status || '').toLowerCase();
  if (s.includes('cancel') || s.includes('reject')) {
    return { type: 'order_cancelled', title: 'Order Cancelled ❌', message: `Your order ${id} was cancelled. Any payment/coins will be refunded shortly.`.trim() };
  }
  if (s.includes('out for delivery')) {
    return { type: 'order_out_for_delivery', title: 'Out for Delivery 🛵', message: `Your order ${id} is on the way! Please keep your 4-digit OTP ready for handover.`.trim() };
  }
  if (s.includes('deliver')) {
    return { type: 'order_delivered', title: 'Order Delivered ✅', message: `Your order ${id} has been delivered successfully. Tap to rate your experience!`.trim() };
  }
  // Final pickup stage. Match new "Picked Up ✅"
  if (s.includes('pick')) {
    return { type: 'order_delivered', title: 'Order Picked Up ✅', message: `Your order ${id} was picked up from the shop. Tap to rate your experience!`.trim() };
  }
  if (s.includes('ready') || s.includes('collect') || s.includes('pack')) {
    return { type: 'order_ready', title: 'Order Ready 🛍️', message: `Your order ${id} is ready to collect from the shop.`.trim() };
  }
  if (s.includes('accept') || s.includes('confirm') || s.includes('prepar')) {
    return { type: 'order_accepted', title: 'Order Accepted 👨‍🍳', message: `The shop accepted your order ${id} and started preparing it.`.trim() };
  }
  if (s.includes('pending') || s.includes('placed')) {
    return { type: 'order_placed', title: 'Order Placed 🎉', message: `Your order ${id} was placed and is waiting for the shop to confirm.`.trim() };
  }
  // Fallback for anything custom the shop adds later.
  return { type: 'order', title: 'Order Update 📦', message: `Your order ${id} is now: ${status}`.trim() };
};

// Title + body for the shop-side notification fired on a new order. Highlights
// URGENT orders and surfaces the customer's pickup time when one was chosen so
// the shopkeeper can prioritise without opening the dashboard.
const buildNewOrderShopNotif = (shortId, totalAmount, isUrgent, pickupTime) => {
  const id = shortId ? `#${shortId}` : '';
  if (isUrgent) {
    return {
      title: "⚡ URGENT Order!",
      message: `URGENT: Order ${id} for ₹${totalAmount} — customer wants it ASAP.`.trim(),
    };
  }
  if (pickupTime) {
    const dt = new Date(pickupTime);
    if (!Number.isNaN(dt.getTime())) {
      // Force IST so the shop sees Indian local time even when the server
      // (Hostinger) is running in UTC.
      const clock = dt.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
      return {
        title: "New Order! 🚀",
        message: `Order ${id} for ₹${totalAmount} · Pickup at ${clock}`.trim(),
      };
    }
  }
  return {
    title: "New Order! 🚀",
    message: `Order ${id} received for ₹${totalAmount}`.trim(),
  };
};

// ==========================================
// 🚀 ONESIGNAL PUSH NOTIFICATION HELPER
// ==========================================
// OneSignal credentials. REST API key MUST come from env. App ID is public
// (it ships in the SDK init in the browser), so the hardcoded fallback is fine.
// Env var names match .env.example: ONESIGNAL_APP_ID / ONESIGNAL_API_KEY.
const ONESIGNAL_APP_ID = process.env.ONESIGNAL_APP_ID || process.env.ONE_SIGNAL_APP_ID || "1da2e78d-0874-4965-a895-42c9237ee92b";
const ONESIGNAL_API_KEY = process.env.ONESIGNAL_API_KEY || process.env.ONE_SIGNAL_API_KEY;
if (!ONESIGNAL_API_KEY) {
  console.error("[OneSignal] ONESIGNAL_API_KEY env var is missing — push notifications will not be sent.");
}
// v16 SDK registers users via OneSignal.login(id), which creates an External ID
// alias. The legacy `include_external_user_ids` field is deprecated and silently
// drops on accounts created in 2024+; use `include_aliases.external_id` with an
// explicit `target_channel` instead.
const sendPushNotification = async (targetUserId, title, message) => {
  if (!ONESIGNAL_API_KEY) return;
  try {
    const payload = {
      app_id: ONESIGNAL_APP_ID,
      target_channel: "push",
      include_aliases: { external_id: [targetUserId.toString()] },
      include_external_user_ids: [targetUserId.toString()],
      headings: { en: title },
      contents: { en: message },
      priority: 10, // ⚡ High priority wakes up phone even when screen is locked/off
      android_visibility: 1, // 🔓 Public on lockscreen
      ttl: 86400, // 24h retention if device is completely turned off
    };
    const response = await fetch("https://onesignal.com/api/v1/notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8", "Authorization": `Basic ${ONESIGNAL_API_KEY}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(3000),
    });
    const data = await response.json().catch(() => ({}));
    console.log("Push Sent Result:", data);
  } catch (err) { console.error("OneSignal Error:", err.message); }
};

// ==========================================
// 📮 ROUTES
// ==========================================


// ==========================================
// ⚡ SERVER-SENT EVENTS (SSE) FOR SHOPS
// ==========================================
const shopSSEClients = new Map();

// Keep connections alive through proxies (Nginx, Hostinger, Vercel) by sending
// a comment ping every 20 seconds. Without this, idle connections are silently
// dropped by the proxy after 30-60s and the shop stops getting live orders.
setInterval(() => {
  shopSSEClients.forEach((clients, shopId) => {
    for (const res of clients) {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        clients.delete(res);
      }
    }
    if (clients.size === 0) shopSSEClients.delete(shopId);
  });
}, 20000);

const notifyShopSSE = (shopId, event) => {
  const sid = String(shopId);
  const clients = shopSSEClients.get(sid);
  if (clients) {
    for (const res of clients) {
      try {
        res.write(`event: ${event}\ndata: {}\n\n`);
      } catch {
        clients.delete(res);
      }
    }
    if (clients.size === 0) shopSSEClients.delete(sid);
  }
};
systemEvents.on('notify_shop', notifyShopSSE);

app.get("/shop-events/:shopId", async (req, res) => {
  try {
    const token = req.query.token;
    if (!token) return res.status(401).json({ error: "Missing token" });
    const shop = await Shop.findOne({ "sessionTokens.token": token }).select('_id').lean();
    if (!shop || shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Invalid session or not your shop" });
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const shopId = req.params.shopId;
    if (!shopSSEClients.has(shopId)) shopSSEClients.set(shopId, new Set());
    shopSSEClients.get(shopId).add(res);

    const cleanup = () => {
      const clients = shopSSEClients.get(shopId);
      if (clients) {
        clients.delete(res);
        if (clients.size === 0) shopSSEClients.delete(shopId);
      }
    };
    req.on("close", cleanup);
    res.on("error", cleanup);
  } catch (err) {
    res.status(500).end();
  }
});

// ==========================================
// ⚡ SERVER-SENT EVENTS (SSE) FOR USERS
// ==========================================
const userSSEClients = new Map();

setInterval(() => {
  userSSEClients.forEach((clients, userId) => {
    for (const res of clients) {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        clients.delete(res);
      }
    }
    if (clients.size === 0) userSSEClients.delete(userId);
  });
}, 20000);

const notifyUserSSE = (userId, event) => {
  const uid = String(userId);
  const clients = userSSEClients.get(uid);
  if (clients) {
    for (const res of clients) {
      try {
        res.write(`event: ${event}\ndata: {}\n\n`);
      } catch {
        clients.delete(res);
      }
    }
    if (clients.size === 0) userSSEClients.delete(uid);
  }
};
systemEvents.on('notify_user', notifyUserSSE);

// ==========================================
// 🛵 SERVER-SENT EVENTS (SSE) FOR RIDERS
// ==========================================
const riderSSEClients = new Map();

setInterval(() => {
  riderSSEClients.forEach((clients, riderId) => {
    for (const res of clients) {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        clients.delete(res);
      }
    }
    if (clients.size === 0) riderSSEClients.delete(riderId);
  });
}, 20000);

const notifyRiderSSE = (riderId, event) => {
  const rid = String(riderId);
  const clients = riderSSEClients.get(rid);
  if (clients) {
    for (const res of clients) {
      try {
        res.write(`event: ${event}\ndata: {}\n\n`);
      } catch {
        clients.delete(res);
      }
    }
    if (clients.size === 0) riderSSEClients.delete(rid);
  }
};

app.get("/rider-events/:riderId", async (req, res) => {
  try {
    const token = req.query.token;
    if (!token) return res.status(401).json({ error: "Missing token" });
    const shop = await Shop.findOne({ "deliveryPartners.sessionTokens.token": token })
      .select('deliveryPartners._id +deliveryPartners.sessionTokens')
      .lean();
    const rider = shop && (shop.deliveryPartners || []).find(p =>
      p._id.toString() === req.params.riderId &&
      Array.isArray(p.sessionTokens) &&
      p.sessionTokens.some(st => st.token === token)
    );
    if (!rider) return res.status(403).json({ error: "Invalid rider session" });

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const riderId = String(req.params.riderId);
    if (!riderSSEClients.has(riderId)) riderSSEClients.set(riderId, new Set());
    riderSSEClients.get(riderId).add(res);

    const cleanup = () => {
      const clients = riderSSEClients.get(riderId);
      if (clients) {
        clients.delete(res);
        if (clients.size === 0) riderSSEClients.delete(riderId);
      }
    };
    req.on("close", cleanup);
    res.on("error", cleanup);
  } catch (err) {
    res.status(500).end();
  }
});

app.get("/user-events/:userId", async (req, res) => {
  try {
    const token = req.query.token;
    if (!token) return res.status(401).json({ error: "Missing token" });
    const user = await User.findOne({ "sessionTokens.token": token }).select('_id').lean();
    if (!user || user._id.toString() !== req.params.userId) {
      return res.status(403).json({ error: "Invalid session or not your account" });
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const userId = req.params.userId;
    if (!userSSEClients.has(userId)) userSSEClients.set(userId, new Set());
    userSSEClients.get(userId).add(res);

    const cleanup = () => {
      const clients = userSSEClients.get(userId);
      if (clients) {
        clients.delete(res);
        if (clients.size === 0) userSSEClients.delete(userId);
      }
    };
    req.on("close", cleanup);
    res.on("error", cleanup);
  } catch (err) {
    res.status(500).end();
  }
});

app.get("/ping", (req, res) => res.send("Zeepzy Server is ALIVE! 🟢"));

// --- NOTIFICATION ROUTES ---
// Bearer-token gated — :userId / :shopId must match the session that's asking.
// Previously unauth'd, so any visitor with a guessed/leaked ObjectId could
// scrape another user's notification history (order statuses, refund pings, etc).
app.get("/notifications/user/:userId", requireUser, async (req, res) => {
  try {
    if (req.user._id.toString() !== req.params.userId) {
      return res.status(403).json({ error: "Not your notifications" });
    }
    res.json(await Notification.find({ userId: req.params.userId }).sort({ createdAt: -1 }).limit(20));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.get("/notifications/shop/:shopId", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your notifications" });
    }
    res.json(await Notification.find({ shopId: req.params.shopId }).sort({ createdAt: -1 }).limit(20));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.patch("/notifications/read-all", async (req, res) => {
  try {
    // Coerce ids to plain strings to defeat operator-injection
    // (e.g. {"userId": {"$ne": null}} would mark every notification read).
    const rawUserId = req.body?.userId;
    const rawShopId = req.body?.shopId;
    const userId = (typeof rawUserId === 'string' || typeof rawUserId === 'number') ? String(rawUserId) : null;
    const shopId = (typeof rawShopId === 'string' || typeof rawShopId === 'number') ? String(rawShopId) : null;
    if (!userId && !shopId) return res.status(400).json({ error: "userId or shopId required" });

    const token = extractBearer(req);
    if (!token) return res.status(401).json({ error: "Missing session token" });

    let filter = null;
    if (userId) {
      if (!mongoose.Types.ObjectId.isValid(userId)) return res.status(400).json({ error: "Invalid id" });
      const user = await User.findOne({ "sessionTokens.token": token }).select('_id');
      if (!user || user._id.toString() !== userId) {
        return res.status(403).json({ error: "Not authorized for these notifications" });
      }
      filter = { userId };
    } else if (shopId) {
      if (!mongoose.Types.ObjectId.isValid(shopId)) return res.status(400).json({ error: "Invalid id" });
      const shop = await Shop.findOne({ "sessionTokens.token": token }).select('_id');
      if (!shop || shop._id.toString() !== shopId) {
        return res.status(403).json({ error: "Not authorized for these notifications" });
      }
      filter = { shopId };
    }

    await Notification.updateMany(filter, { $set: { isRead: true } });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: "Failed to update notifications" }); }
});

// 🚨 ADMIN OVERRIDE PING ROUTE
app.post("/admin/ping-shop", requireAdmin, async (req, res) => {
  try {
    const { shopId, orderId, adminName } = req.body;

    if (!shopId || !orderId) {
      return res.status(400).json({ error: "Missing shopId or orderId" });
    }

    const shortOrder = orderId.toString().slice(-5).toUpperCase();
    const urgentMessage = `🚨 URGENT: Please process Order #${shortOrder} immediately! The customer is waiting.`;

    await Notification.create({
      shopId: shopId,
      orderId: orderId,
      type: 'new_order',
      title: "⚠️ ADMIN ALERT",
      message: urgentMessage
    });

    await sendPushNotification(shopId, "⚠️ ADMIN ALERT", urgentMessage);

    // Log the ping in the order's ops trail so later admins see it was tried.
    try {
      await Order.findByIdAndUpdate(orderId, {
        $push: { opsLog: { action: 'ping', adminName: adminName || 'admin', text: 'Sent urgent ping to shop', at: new Date() } }
      });
    } catch (e) { console.error("ops-log on ping failed:", e.message); }

    res.json({ success: true });
  } catch (err) {
    console.error("Ping Error:", err);
    res.status(500).json({ error: err.message });
  }
});

// --- 🛡️ OPS CONSOLE: admin force actions on stalled orders ---

// POST /admin/orders/:id/force-cancel — runs the same auto-cancel path the
// T+15min worker uses: refunds coins, flags pending UPI refund, notifies both
// sides. Use when the shop can't be reached or the customer asks to cancel.
app.post("/admin/orders/:id/force-cancel", requireAdmin, async (req, res) => {
  try {
    const order = await Order.findById(req.params.id)
      .populate('shopId', 'name phone')
      .populate('userId', 'name phone');
    if (!order) return res.status(404).json({ error: "Order not found" });
    if (order.status?.includes('✅') || order.status?.includes('❌')) {
      return res.status(400).json({ error: "Order is already closed" });
    }

    const adminName = (req.body && req.body.adminName) || 'admin';
    const reason = (req.body && req.body.reason) || 'admin force-cancel';
    const shortId = order._id.toString().slice(-5).toUpperCase();

    await cancelOrderWithRefund(order, {
      statusLabel: 'Cancelled ❌ (by admin)',
      customerTitle: 'Order Cancelled ❌',
      customerMsg: `Order #${shortId} was cancelled by support. Refund is being processed.`,
      shopTitle: '⚠️ Order Cancelled by Admin',
      shopMsg: `Order #${shortId} was cancelled by support (${reason}).`,
    });

    // Stamp the ops trail.
    await Order.findByIdAndUpdate(order._id, {
      $push: { opsLog: { action: 'force_cancel', adminName, text: reason, at: new Date() } }
    });

    res.json({ success: true });
  } catch (err) {
    console.error("force-cancel error:", err);
    res.status(500).json({ error: err.message });
  }
});

// POST /admin/orders/:id/force-accept — set status to "Accepted 👨‍🍳" on the
// shop's behalf. Use after a phone call where the shop confirmed verbally
// but can't tap Accept (offline phone, app crashed, etc).
app.post("/admin/orders/:id/force-accept", requireAdmin, async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found" });
    if (order.status !== 'Pending') {
      return res.status(400).json({ error: `Order is already ${order.status}` });
    }

    const adminName = (req.body && req.body.adminName) || 'admin';
    const reason = (req.body && req.body.reason) || 'admin force-accept';
    const newStatus = 'Accepted 👨‍🍳';

    const stockClaim = await Order.updateOne(
      { _id: order._id, status: 'Pending', stockDeducted: { $ne: true } },
      { $set: { stockDeducted: true } }
    );
    if (stockClaim.modifiedCount === 1) {
      try {
        const { deductedEntries } = await adjustShopStockForItems(order.shopId, order.items, -1);
        order.stockDeducted = true;
        order.stockDeductedItems = deductedEntries;
      } catch (stockErr) {
        console.error('force-accept stock adjust failed:', stockErr.message);
      }
    }

    order.status = newStatus;
    order.statusHistory = [...(order.statusHistory || []), { status: newStatus, at: new Date() }];
    order.opsLog = [...(order.opsLog || []), { action: 'force_accept', adminName, text: reason, at: new Date() }];
    await order.save();

    // Tell the customer the order was accepted (matches normal flow).
    if (order.userId && mongoose.Types.ObjectId.isValid(order.userId)) {
      try {
        const shortId = order._id.toString().slice(-5).toUpperCase();
        const { type, title, message } = orderNotificationFor(newStatus, shortId);
        await Notification.create({ userId: order.userId, orderId: order._id, type, title, message });
        await sendPushNotification(order.userId, title, message);
      } catch (e) { console.error('force-accept notify failed:', e.message); }
    }

    res.json({ success: true, order });
  } catch (err) {
    console.error("force-accept error:", err);
    res.status(500).json({ error: err.message });
  }
});

// POST /admin/orders/:id/ops-log — append a free-form note (e.g. "called shop
// at 14:32, no answer"). Lets successive admins see what was already tried.
app.post("/admin/orders/:id/ops-log", requireAdmin, async (req, res) => {
  try {
    const { text, adminName, action } = req.body || {};
    if (!text || !String(text).trim()) return res.status(400).json({ error: "Note text required" });

    const updated = await Order.findByIdAndUpdate(
      req.params.id,
      { $push: { opsLog: { action: action || 'note', adminName: adminName || 'admin', text: String(text).trim(), at: new Date() } } },
      { new: true }
    );
    if (!updated) return res.status(404).json({ error: "Order not found" });
    res.json({ success: true, opsLog: updated.opsLog });
  } catch (err) {
    console.error("ops-log error:", err);
    res.status(500).json({ error: err.message });
  }
});

// --- PARCHI ROUTES ---
// Bearer-token gated. userId is taken from the session, not the body — used to
// be unauth'd, which let anyone forge uploads attributed to any user or shop.
// Rate-limited: 10 uploads per minute per IP to stop spam fills of Cloudinary.
app.post("/upload-parchi", rateLimit('upload-parchi', 10, 60 * 1000), requireUser, upload.single('parchiImage'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No image." });
  try {
    const shopId = req.body?.shopId && mongoose.isValidObjectId(req.body.shopId) ? req.body.shopId : null;
    if (!shopId) return res.status(400).json({ error: "Valid shopId required" });
    const result = await cloudinary.uploader.upload(req.file.path, { folder: 'packitout_parchis' });
    const newParchi = new Parchi({
      userId: req.user._id.toString(),
      shopId,
      customerName: req.user.name || req.body.customerName || 'Customer',
      imageUrl: result.secure_url,
    });
    await newParchi.save();
    notifyShopSSE(shopId, "refresh_parchis");

    // 🔊 Real-Time Soundbox Announcement: "New shopping list received"
    notifyParchiSoundbox({
      shopId,
      customerName: newParchi.customerName,
      parchiId: newParchi._id.toString(),
    }).catch((e) => console.error("[Soundbox MQTT] Parchi notify error:", e.message));

    res.status(200).json({ success: true, parchi: newParchi });
  } catch (error) {
    res.status(500).json({ error: "Upload failed." });
  } finally {
    safeUnlink(req.file?.path);
  }
});

// --- 📋 PARCHI DAILY USAGE TRACKER ---
// Tracks per-user extraction scans so when a user scans 3 times in a day,
// they are prompted with the option to send their list directly to the shopkeeper.
const userDailyParchiScans = new Map();
const getDailyParchiScanCount = (userId) => {
  const today = new Date().toISOString().slice(0, 10);
  const key = `${userId}:${today}`;
  return userDailyParchiScans.get(key) || 0;
};
const incrementDailyParchiScanCount = (userId) => {
  const today = new Date().toISOString().slice(0, 10);
  const key = `${userId}:${today}`;
  const count = (userDailyParchiScans.get(key) || 0) + 1;
  userDailyParchiScans.set(key, count);
  return count;
};

// Hindi / Hinglish grocery terms dictionary for smart matching
const GROCERY_SYNONYMS = {
  atta: ['flour', 'gehu', 'chakki', 'wheat', 'maida', 'suji'],
  tel: ['oil', 'mustard', 'soyabean', 'sunflower', 'refined', 'kachi ghani'],
  oil: ['tel', 'mustard', 'soyabean', 'sunflower', 'refined'],
  chini: ['sugar', 'shakar'],
  sugar: ['chini', 'shakar'],
  namak: ['salt'],
  salt: ['namak'],
  doodh: ['milk', 'dairy', 'curd', 'dahi'],
  milk: ['doodh', 'dairy', 'taaza', 'gold'],
  chai: ['tea', 'patti'],
  tea: ['chai', 'patti'],
  sabun: ['soap', 'bar', 'bath'],
  soap: ['sabun', 'bar'],
  surf: ['detergent', 'washing', 'powder', 'detergent powder'],
  detergent: ['surf', 'washing powder', 'tide', 'aerial'],
  anda: ['egg', 'eggs'],
  egg: ['anda', 'eggs'],
  chawal: ['rice', 'basmati', 'kolam'],
  rice: ['chawal', 'basmati'],
  dal: ['pulse', 'toor', 'moong', 'chana', 'urad', 'masoor', 'arhar'],
  haldi: ['turmeric'],
  mirch: ['chilli', 'mirchi', 'red chilli'],
  dhaniya: ['coriander'],
  jeera: ['cumin'],
  besan: ['gram flour'],
  poha: ['flattened rice', 'chivda'],
  biscuit: ['biscuits', 'cookie', 'rusk'],
  maggi: ['noodles', 'noodle', 'instant noodles'],
};

// 🤖 AI PARCHI EXTRACTION — Ultra Low-Token Vision OCR + Interactive Auto-Match Engine
// 1. Gemini performs strictly vision OCR & entity decomposition (<400 tokens vs 40,000+ tokens previously).
// 2. High-speed local match engine scores available inventory items and returns:
//    - High-confidence primary matches (>85%)
//    - Top 3 alternative variant options for ambiguous items (e.g. Soyabean vs Mustard vs Sunflower oil)
//    - Daily scan counter (notifies when user exceeds 3 scans/day)
app.post("/extract-parchi", rateLimit('extract-parchi', 6, 60 * 1000), requireUser, upload.single('parchiImage'), async (req, res) => {
  if (!genAI) return res.status(500).json({ error: "GEMINI_API_KEY not configured on the server." });
  if (!req.file) return res.status(400).json({ error: "No image." });

  try {
    const shopId = req.body.shopId && mongoose.isValidObjectId(req.body.shopId) ? req.body.shopId : null;

    // 1. Gather all available in-stock products for this shop (or master catalog)
    let availableProducts = [];
    if (shopId) {
      const shop = await Shop.findById(shopId).populate('inventory.product').lean();
      if (shop && shop.inventory) {
        for (const inv of shop.inventory) {
          if (!inv.product || inv.inStock === false) continue;
          const p = inv.product;
          availableProducts.push({
            _id: p._id.toString(),
            name: p.name || "",
            brand: p.brand || "",
            qnty: p.qnty || "",
            category: p.category || "",
            mrp: p.mrp || 0,
            sellingPrice: inv.sellingPrice || p.mrp || 0,
            image: p.image || "",
            emoji: p.emoji || "🛒",
          });
        }
      }
    }
    if (availableProducts.length === 0) {
      const all = await MasterProduct.find({}).limit(1000).lean();
      for (const p of all) {
        availableProducts.push({
          _id: p._id.toString(),
          name: p.name || "",
          brand: p.brand || "",
          qnty: p.qnty || "",
          category: p.category || "",
          mrp: p.mrp || 0,
          sellingPrice: p.sellingPrice || p.mrp || 0,
          image: p.image || "",
          emoji: p.emoji || "🛒",
        });
      }
    }

    // 2. Read image buffer for Gemini Vision
    const imageBuffer = fs.readFileSync(req.file.path);
    const imagePart = {
      inlineData: {
        data: imageBuffer.toString('base64'),
        mimeType: req.file.mimetype || 'image/jpeg',
      }
    };

    // 3. Ultra Low-Token Vision Prompt (Zero catalog dump -> 98% token reduction)
    const prompt = `You are an expert Indian grocery shopping list ("parchi") reader.
The text is handwritten in Hindi (Devanagari), English, or Hinglish (e.g., "२ किलो आशीर्वाद आटा", "Fortune tel 1L", "Tide sabun 2", "Chai patti 250g", "Maggi 4 pkt", "namak 1", "doodh 2 packet", "sugar 1kg").

Extract every grocery line item from the image into a JSON array.
For each item provide:
- "rawText": exact handwriting transcribed (e.g. "२ किलो आटा")
- "cleanItem": clean generic grocery name in English (e.g. "Atta", "Cooking Oil", "Milk", "Salt", "Sugar", "Tea", "Soap", "Washing Powder", "Biscuits", "Noodles", "Rice", "Dal")
- "brand": brand if written/implied, else "" (e.g. "Aashirvaad", "Fortune", "Tata", "Amul", "Tide", "Surf Excel", "Parle-G")
- "packSize": pack weight/volume if written, else "" (e.g. "1kg", "500g", "1L", "250g", "5kg")
- "qty": number of units/packs wanted (integer, default 1 if not specified)
- "unit": unit if written ("kg", "g", "L", "ml", "packet", "piece"), else ""

Return ONLY valid JSON (no markdown formatting, no commentary):
[
  { "rawText": "...", "cleanItem": "...", "brand": "...", "packSize": "...", "qty": 1, "unit": "..." }
]`;

    // 4. Generate content with automatic model fallback
    const candidateModels = ["gemini-2.5-flash", "gemini-flash-latest", "gemini-2.5-flash-lite"];
    let text = null;
    let lastError = null;

    for (const modelName of candidateModels) {
      try {
        const model = genAI.getGenerativeModel({
          model: modelName,
          generationConfig: {
            responseMimeType: "application/json",
            temperature: 0.15,
          },
        });
        const result = await model.generateContent([prompt, imagePart]);
        text = result.response.text();
        if (text) break;
      } catch (err) {
        lastError = err;
        console.warn(`Parchi OCR with ${modelName} failed, trying next candidate:`, err.message);
      }
    }

    if (!text) {
      throw lastError || new Error("AI could not read the image.");
    }

    let extracted;
    try {
      extracted = JSON.parse(text);
    } catch (e) {
      console.error("Gemini returned non-JSON:", text);
      return res.status(502).json({ error: "AI response could not be parsed.", raw: text });
    }
    if (!Array.isArray(extracted)) extracted = [];

    // 4. Two-Stage Scoring & Multi-Alternative Match Engine
    const scoreProductMatch = (product, line) => {
      let score = 0;
      const pName = (product.name || '').toLowerCase();
      const pBrand = (product.brand || '').toLowerCase();
      const pQnty = (product.qnty || '').toLowerCase();
      const pCat = (product.category || '').toLowerCase();

      const lineRaw = (line.rawText || '').toLowerCase();
      const lineClean = (line.cleanItem || '').toLowerCase();
      const lineBrand = (line.brand || '').toLowerCase();
      const linePack = (line.packSize || '').toLowerCase();

      // Brand matching (+40)
      if (lineBrand && pBrand) {
        if (pBrand === lineBrand || pName.includes(lineBrand)) {
          score += 40;
        } else if (lineBrand.includes(pBrand)) {
          score += 30;
        }
      }

      // Clean item name matching (+30)
      if (lineClean) {
        const cleanTokens = lineClean.split(/\s+/).filter(t => t.length > 2);
        for (const t of cleanTokens) {
          if (pName.includes(t) || pCat.includes(t)) {
            score += 25;
            break;
          }
        }
      }

      // Raw text tokens in name (+20)
      const rawTokens = lineRaw.replace(/[^a-zA-Z0-9\u0900-\u097F\s]/g, ' ').split(/\s+/).filter(t => t.length > 2);
      for (const t of rawTokens) {
        if (pName.includes(t)) {
          score += 15;
          break;
        }
      }

      // Pack size matching (+20)
      if (linePack && (pQnty.includes(linePack) || pName.includes(linePack))) {
        score += 20;
      }

      // Indian grocery synonyms (+25)
      for (const [key, syns] of Object.entries(GROCERY_SYNONYMS)) {
        if (lineRaw.includes(key) || lineClean.includes(key)) {
          for (const syn of syns) {
            if (pName.includes(syn) || pCat.includes(syn)) {
              score += 25;
              break;
            }
          }
        }
      }

      return score;
    };

    const items = extracted.map((line) => {
      const qty = Number.isFinite(line.qty) ? Math.max(1, Math.floor(line.qty)) : 1;
      const rawText = line.rawText || "";
      const cleanItem = line.cleanItem || "";
      const brand = line.brand || "";
      const packSize = line.packSize || "";

      // Score against all in-stock products
      const scoredCandidates = availableProducts
        .map(p => ({ product: p, score: scoreProductMatch(p, line) }))
        .filter(c => c.score >= 25)
        .sort((a, b) => b.score - a.score);

      const best = scoredCandidates[0];
      const hasGoodMatch = best && best.score >= 40;
      const bestProduct = hasGoodMatch ? best.product : null;
      const confidence = best ? (best.score >= 70 ? 'high' : best.score >= 40 ? 'medium' : 'low') : 'low';

      // Gather top alternative suggestions (up to 3 distinct items)
      const alternatives = scoredCandidates
        .slice(hasGoodMatch ? 1 : 0, hasGoodMatch ? 4 : 3)
        .map(c => ({
          _id: c.product._id,
          name: c.product.name,
          brand: c.product.brand,
          qnty: c.product.qnty,
          mrp: c.product.mrp,
          sellingPrice: c.product.sellingPrice,
          image: c.product.image,
          emoji: c.product.emoji,
        }));

      return {
        rawText,
        cleanItem,
        brand,
        packSize,
        matched: hasGoodMatch,
        confidence,
        qty,
        product: bestProduct ? {
          _id: bestProduct._id,
          name: bestProduct.name,
          brand: bestProduct.brand,
          qnty: bestProduct.qnty,
          mrp: bestProduct.mrp,
          sellingPrice: bestProduct.sellingPrice,
          image: bestProduct.image,
          emoji: bestProduct.emoji,
        } : null,
        alternatives,
        suggestedSearch: (brand ? `${brand} ${cleanItem}` : (cleanItem || rawText)).trim(),
      };
    });

    // 5. Track daily user parchi scan count
    const userId = req.user._id.toString();
    const dailyCount = incrementDailyParchiScanCount(userId);
    const dailyLimitReached = dailyCount >= 3;

    res.json({
      success: true,
      items,
      dailyCount,
      dailyLimitReached,
    });
  } catch (err) {
    console.error("Parchi extraction error:", err);
    res.status(500).json({ error: err.message || "Extraction failed." });
  } finally {
    safeUnlink(req.file?.path);
  }
});
// Parchi (handwritten shopping list) lookups. Bearer-token gated — only the
// shop that owns the parchis or the user who uploaded them can read them.
// Previously unauth'd, which let any visitor list another shop's pending
// parchis or another user's uploads.
app.get("/parchis/:shopId", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const parchis = await Parchi.find({ shopId: req.params.shopId, status: 'pending' })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    const userIds = [...new Set(
      parchis.map(p => p.userId).filter(id => id && mongoose.isValidObjectId(id))
    )];
    if (userIds.length > 0) {
      const users = await User.find({ _id: { $in: userIds } })
        .select('name phone addresses.phone')
        .lean();
      const userMap = new Map(users.map(u => [u._id.toString(), u]));
      for (const p of parchis) {
        const u = p.userId ? userMap.get(String(p.userId)) : null;
        if (u) {
          p.customerPhone = u.phone || u.addresses?.find(a => a?.phone)?.phone || '';
          if (!p.customerName && u.name) p.customerName = u.name;
        }
      }
    }
    res.json(parchis);
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.get("/parchis/user/:userId", requireUser, async (req, res) => {
  try {
    if (req.user._id.toString() !== req.params.userId) {
      return res.status(403).json({ error: "Not your parchis" });
    }
    res.json(await Parchi.find({ userId: req.params.userId, status: 'pending' }).sort({ createdAt: -1 }));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.get("/admin/all-parchis", requireAdmin, async (req, res) => {
  try { res.json(await Parchi.find({ status: 'pending' }).sort({ createdAt: -1 })); } catch (err) { res.status(500).json({ error: err.message }); }
});

// 🧾 PARCHI BILL — shop builds a quote for a customer's handwritten list.
// Bearer-token gated; shop must own the parchi. Items are re-validated against
// the shop's live inventory so a shop can't quote out-of-stock items and
// prices snap back to the shop's current sellingPrice (the dashboard UI is
// already wired to the same numbers, but the server is the source of truth).
app.post("/parchis/:id/send-bill", requireShop, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "Invalid parchi id" });
    const parchi = await Parchi.findById(req.params.id);
    if (!parchi) return res.status(404).json({ error: "Parchi not found" });
    if (String(parchi.shopId) !== req.shop._id.toString()) {
      return res.status(403).json({ error: "Not your parchi" });
    }
    if (parchi.status !== 'pending') {
      return res.status(400).json({ error: `Bill already ${parchi.status}` });
    }

    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (items.length === 0) return res.status(400).json({ error: "items required" });

    const shop = await Shop.findById(req.shop._id).populate('inventory.product');
    if (!shop) return res.status(404).json({ error: "Shop not found" });
    if (!shop.upiId || !String(shop.upiId).includes('@')) {
      return res.status(400).json({ error: "Set your UPI ID in shop profile before sending a bill." });
    }

    // Build the inventory lookup, then snap each requested item to the shop's
    // canonical product + sellingPrice. Drops anything not in stock — we won't
    // quote items the shop can't actually fulfill.
    const invByProduct = new Map();
    for (const inv of (shop.inventory || [])) {
      if (!inv.product || inv.inStock === false) continue;
      invByProduct.set(inv.product._id.toString(), { inv, product: inv.product });
    }

    const billItems = [];
    let totalAmount = 0;
    for (const raw of items) {
      const pid = raw?.productId && mongoose.isValidObjectId(raw.productId) ? raw.productId.toString() : null;
      if (!pid) continue;
      const match = invByProduct.get(pid);
      if (!match) continue; // not in stock at this shop — silently drop
      const qty = Math.max(1, Math.min(99, Math.floor(Number(raw.qty) || 1)));
      const price = Number(match.inv.sellingPrice || match.product.mrp || 0);
      billItems.push({
        productId: match.product._id,
        name: match.product.name,
        qty,
        price,
        image: match.product.image || '',
        emoji: match.product.emoji || '',
      });
      totalAmount += price * qty;
    }
    if (billItems.length === 0) {
      return res.status(400).json({ error: "None of the items are currently in stock at this shop." });
    }

    parchi.bill = {
      items: billItems,
      totalAmount,
      sentAt: new Date(),
      shopUpiId: shop.upiId,
      shopName: shop.name || '',
    };
    parchi.status = 'quoted';
    await parchi.save();

    let customerPhone = '';
    if (parchi.userId && mongoose.isValidObjectId(parchi.userId)) {
      const customerUser = await User.findById(parchi.userId).select('phone addresses.phone').lean();
      if (customerUser) {
        customerPhone = customerUser.phone || customerUser.addresses?.find(a => a?.phone)?.phone || '';
      }
      const title = '🧾 Your Bill is Ready';
      const body = `${shop.name || 'The shop'} prepared your parchi: ₹${totalAmount}. Tap to pay or choose pay-on-pickup.`;
      try {
        await Notification.create({ userId: parchi.userId, type: 'system', title, message: body });
        await sendPushNotification(parchi.userId, title, body);
      } catch (e) { console.log('parchi bill notify skipped:', e.message); }
    }

    res.json({ success: true, parchi, customerPhone });
  } catch (err) {
    console.error('send-bill error:', err);
    res.status(500).json({ error: err.message });
  }
});

// 🧾 PARCHI BILL — customer accepts a quoted bill. paymentMethod is either:
//   'UPI' — customer has already paid via UPI deep link to shop's UPI ID
//   'POP' — pay on pickup (cash/UPI to shop at the counter)
// Either way, an Order is created with the bill's items + total so the order
// shows up in OrdersPage and the shop's OrdersTab like a normal order.
app.post("/parchis/:id/accept-bill", requireUser, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "Invalid parchi id" });
    const parchi = await Parchi.findById(req.params.id);
    if (!parchi) return res.status(404).json({ error: "Parchi not found" });
    if (String(parchi.userId) !== req.user._id.toString()) {
      return res.status(403).json({ error: "Not your parchi" });
    }
    if (parchi.status !== 'quoted') {
      return res.status(400).json({ error: `Bill is ${parchi.status}, not awaiting confirmation` });
    }
    const method = String(req.body?.paymentMethod || '').toUpperCase();
    if (!['UPI', 'POP'].includes(method)) {
      return res.status(400).json({ error: "paymentMethod must be 'UPI' or 'POP'." });
    }
    const bill = parchi.bill || {};
    if (!Array.isArray(bill.items) || bill.items.length === 0 || !(bill.totalAmount > 0)) {
      return res.status(400).json({ error: "Bill is incomplete." });
    }
    if (!mongoose.isValidObjectId(parchi.shopId)) {
      return res.status(400).json({ error: "Invalid shop reference on parchi." });
    }

    const isDelivery = String(req.body?.fulfillmentType || '').toUpperCase() === 'DELIVERY';
    let safeDeliveryFee = 0;
    let deliveryOtp = '';
    let sanitizedDeliveryAddress = undefined;

    if (isDelivery) {
      const shop = await Shop.findById(parchi.shopId)
        .select('pincode serviceablePincodes location deliveryEnabledByAdmin deliveryActive deliveryMinOrder deliveryFee deliveryMaxDistanceKm')
        .lean();
      if (!shop) return res.status(404).json({ error: "Shop not found." });
      const check = validateDeliveryOrder(shop, Number(bill.totalAmount || 0), req.body?.deliveryAddress);
      if (!check.ok) {
        return res.status(400).json({ error: check.error });
      }
      safeDeliveryFee = check.deliveryFee;
      deliveryOtp = String(Math.floor(1000 + Math.random() * 9000));
      sanitizedDeliveryAddress = check.sanitizedAddress;
    }

    // Atomic state transition so two concurrent accepts don't both create
    // an order. The losing call sees modifiedCount=0 and bails.
    const claim = await Parchi.updateOne(
      { _id: parchi._id, status: 'quoted' },
      { $set: { status: 'accepted', acceptedPaymentMethod: method } }
    );
    if (claim.modifiedCount !== 1) {
      return res.status(409).json({ error: "Bill was already accepted or cancelled." });
    }

    const orderItems = bill.items.map(it => ({
      productId: it.productId,
      name: it.name,
      qty: it.qty,
      price: it.price,
      sellingPrice: it.price,
      image: it.image,
      emoji: it.emoji,
    }));
    const finalTotal = Math.max(0, Number((Number(bill.totalAmount || 0) + safeDeliveryFee).toFixed(2)));
    const order = await Order.create({
      userId: req.user._id,
      shopId: parchi.shopId,
      items: orderItems,
      totalAmount: finalTotal,
      deliveryFee: safeDeliveryFee,
      fulfillmentType: isDelivery ? 'DELIVERY' : 'PICKUP',
      deliveryAddress: isDelivery ? sanitizedDeliveryAddress : undefined,
      deliveryOtp,
      paymentMethod: method === 'UPI' ? 'UPI' : 'POP',
      // UPI starts as 'PendingVerification' — the shop confirms receipt via
      // POST /orders/:id/mark-paid once the money lands in their UPI app.
      // The previous behaviour saved UPI orders as 'Paid' before any proof
      // of payment, which let a customer "accept-bill via UPI" and never
      // actually transfer the money.
      paymentStatus: method === 'UPI' ? 'PendingVerification' : 'Unpaid',
      status: 'Pending',
      imageUrl: parchi.imageUrl || '',
      statusHistory: [{ status: 'Pending', at: new Date() }],
    });
    await Parchi.updateOne({ _id: parchi._id }, { $set: { orderId: order._id } });

    // Notify shop — same shape as the regular new-order notif.
    const shortId = order._id.toString().slice(-5).toUpperCase();
    const { title: shopTitle, message: shopMessage } = buildNewOrderShopNotif(shortId, order.totalAmount, false, null);
    try {
      await Notification.create({ shopId: parchi.shopId, orderId: order._id, type: 'new_order', title: shopTitle, message: shopMessage });
      await sendPushNotification(parchi.shopId, shopTitle, shopMessage);
    } catch (e) { console.log('parchi accept shop notify skipped:', e.message); }

    // 🔊 Real-Time Soundbox Announcement for Accepted Parchi Order
    notifySoundbox({
      shopId: parchi.shopId,
      amount: order.totalAmount,
      itemCount: order.items ? order.items.length : 1,
      totalQuantity: order.items ? order.items.reduce((sum, it) => sum + (Number(it.qty) || 1), 0) : 1,
      orderId: `ORD-${shortId}`,
      paymentMethod: order.paymentMethod || 'POP',
    }).catch((e) => console.error("[Soundbox MQTT] Accept bill order notify error:", e.message));

    res.json({ success: true, order });
  } catch (err) {
    console.error('accept-bill error:', err);
    res.status(500).json({ error: err.message });
  }
});

// User's own parchis with any status — fuels the "My Bills" list so customers
// can find a quote they missed in the bell.
app.get("/parchis/user/:userId/all", requireUser, async (req, res) => {
  try {
    if (req.user._id.toString() !== req.params.userId) {
      return res.status(403).json({ error: "Not your parchis" });
    }
    const list = await Parchi.find({ userId: req.params.userId })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    const shopIds = [...new Set(list.map(p => String(p.shopId || '')).filter(id => mongoose.Types.ObjectId.isValid(id)))];
    const shops = shopIds.length > 0
      ? await Shop.find({ _id: { $in: shopIds } })
        .select('name pincode serviceablePincodes location deliveryEnabledByAdmin deliveryActive deliveryMinOrder deliveryFee deliveryMaxDistanceKm deliveryEstimatedMins')
        .lean()
      : [];
    const shopMap = new Map(shops.map(s => [String(s._id), s]));
    res.json(list.map(p => ({ ...p, shopDelivery: shopMap.get(String(p.shopId || '')) || null })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Admin manual coin adjustment. Set or add to a user's coin balance from the
// Users tab. Used to be done via PATCH /users/:id with { coins }, but that
// route is now field-whitelisted (the customer can't change their own coins).
app.post("/admin/users/:id/coins", requireAdmin, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: "Invalid user id" });
    }
    const mode = req.body?.mode === 'inc' ? 'inc' : 'set';
    const value = Number(req.body?.value);
    if (!Number.isFinite(value)) return res.status(400).json({ error: "value must be a number" });

    const update = mode === 'inc'
      ? { $inc: { coins: Math.floor(value) } }
      : { $set: { coins: Math.max(0, Math.floor(value)) } };
    const user = await User.findByIdAndUpdate(req.params.id, update, { new: true });
    if (!user) return res.status(404).json({ error: "User not found" });
    res.json(user);
  } catch (err) { res.status(500).json({ error: "Failed to update coins" }); }
});

// 🧑‍💼 Admin "drill-into-user" view. One round-trip returns everything the
// admin UserProfileModal renders: profile, derived stats, full order history
// (shop populated), reviews left, complaints filed, parchis uploaded, plus
// derived "interests" (top brands / items / favourite shop, urgent/COD splits).
// Heavy by design — only the admin tab hits it, paginated drill-down can come
// later if the order list grows large.
app.get("/admin/users/:id/profile", requireAdmin, async (req, res) => {
  try {
    const userId = req.params.id;
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ error: "Invalid user id" });
    }

    // Run the independent fetches in parallel to keep the modal snappy.
    const [user, orders, reviews, complaints, parchis] = await Promise.all([
      User.findById(userId).populate('primaryShop', 'name pincode').lean(),
      Order.find({ userId }).populate('shopId', 'name pincode phone').sort({ createdAt: -1 }).lean(),
      Review.find({ userId }).sort({ createdAt: -1 }).lean(),
      Complaint.find({ userId }).populate('shopId', 'name').sort({ createdAt: -1 }).lean(),
      Parchi.find({ userId: String(userId) }).sort({ createdAt: -1 }).lean(),
    ]);
    if (!user) return res.status(404).json({ error: "User not found" });

    // ObjectId embeds creation timestamp — use it as a free "joined date"
    // even though userSchema has no timestamps field.
    const joinedAt = user._id && user._id.getTimestamp ? user._id.getTimestamp() : null;

    // ---- Derived stats over the full order history ----
    const successfulOrders = orders.filter(o => !/cancel|reject/i.test(o.status || ''));
    const totalSpent = successfulOrders.reduce((s, o) => s + (Number(o.totalAmount) || 0), 0);
    const totalCoinsSpent = successfulOrders.reduce((s, o) => s + (Number(o.coinsUsed) || 0), 0);
    const urgentCount = successfulOrders.filter(o => o.isUrgent).length;
    const codCount = successfulOrders.filter(o => (o.paymentMethod || '').toUpperCase() === 'COD').length;
    const lastOrderAt = orders.length ? orders[0].createdAt : null;
    const daysSinceLastOrder = lastOrderAt ? Math.floor((Date.now() - new Date(lastOrderAt).getTime()) / 86400000) : null;

    // ---- Interests: tally brands, items, shops across all line items ----
    const brandCount = new Map();
    const itemCount = new Map(); // key: productId || name
    const shopCount = new Map();
    const shopNames = new Map(); // shopId -> name (for display)
    for (const o of successfulOrders) {
      if (o.shopId && o.shopId._id) {
        const sid = o.shopId._id.toString();
        shopCount.set(sid, (shopCount.get(sid) || 0) + 1);
        if (o.shopId.name) shopNames.set(sid, o.shopId.name);
      }
      for (const line of (o.items || [])) {
        const brand = (line.brand || '').trim();
        if (brand) brandCount.set(brand, (brandCount.get(brand) || 0) + Number(line.qty || 1));
        const itemKey = (line.productId || line.name || '').toString();
        if (itemKey) {
          const prev = itemCount.get(itemKey) || { name: line.name || itemKey, qty: 0, image: line.image, emoji: line.emoji, brand };
          prev.qty += Number(line.qty || 1);
          itemCount.set(itemKey, prev);
        }
      }
    }
    const topFromMap = (map, n) => [...map.entries()]
      .sort((a, b) => b[1] - a[1]).slice(0, n);

    const interests = {
      topBrands: topFromMap(brandCount, 5).map(([brand, qty]) => ({ brand, qty })),
      topItems: [...itemCount.values()].sort((a, b) => b.qty - a.qty).slice(0, 8),
      favouriteShop: (() => {
        const top = topFromMap(shopCount, 1)[0];
        if (!top) return null;
        const [sid, orderCount] = top;
        return { shopId: sid, name: shopNames.get(sid) || 'Unknown shop', orderCount };
      })(),
      urgentRatio: successfulOrders.length ? Number((urgentCount / successfulOrders.length).toFixed(2)) : 0,
      codRatio: successfulOrders.length ? Number((codCount / successfulOrders.length).toFixed(2)) : 0,
    };

    // Strip secrets — password and sessionTokens (the latter is select:false so
    // shouldn't be here, but defensive).
    const { password, sessionTokens, ...safeUser } = user;

    res.json({
      user: safeUser,
      stats: {
        joinedAt,
        totalOrders: orders.length,
        successfulOrders: successfulOrders.length,
        cancelledOrders: orders.length - successfulOrders.length,
        totalSpent: Number(totalSpent.toFixed(2)),
        totalCoinsSpent,
        lastOrderAt,
        daysSinceLastOrder,
      },
      interests,
      orders,
      reviews,
      complaints,
      parchis,
    });
  } catch (err) {
    console.error("admin user profile error:", err);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 💳 PAYMENT (direct UPI to shop + pay-on-pickup)
// ==========================================
// We deliberately do NOT have a payment gateway. Two methods are supported:
//   'UPI' — customer transfers to the shop's UPI ID via deep link at checkout,
//           order is created with paymentStatus='PendingVerification', shop
//           confirms receipt from OrdersTab via POST /orders/:id/mark-paid.
//   'POP' — pay on pickup (cash / in-person UPI), paymentStatus='Unpaid' until
//           the shop marks the order Picked Up ✅.
// computeTrustedTotal is still the source of truth for the cart total in
// either case — the client price/total fields are never trusted.

// Recompute the trusted cart total from the shop's current inventory.
// Frontend prices/totals are NEVER trusted — we always recompute server-side.
// ⚡ Optimized: checks shopLeanMenuCache first (0 ms, 0 DB roundtrips).
// On cold cache miss, queries only needed cart products with parallel Promise.all.
const computeTrustedTotal = async (shopId, items, coinsUsed) => {
  const sid = String(shopId);
  const cached = shopLeanMenuCache.get(sid);
  let shop = null;
  const invByProductId = {};
  const productMap = new Map();

  // If menu is in memory and within fresh window (15 minutes), validate cart instantly in RAM (0 ms!)
  if (cached && cached.data && (Date.now() < (cached.expiresAt + 10 * 60 * 1000))) {
    shop = cached.data;
    for (const inv of (shop.inventory || [])) {
      if (!inv?.product) continue;
      const pidStr = (typeof inv.product === 'object' && inv.product?._id)
        ? inv.product._id.toString()
        : String(inv.product);
      invByProductId[pidStr] = inv;
    }
  } else {
    // Cache miss: gather needed product IDs
    const neededPids = new Set();
    let hasCombos = false;
    for (const line of (items || [])) {
      if (line.isCombo) {
        hasCombos = true;
      } else {
        const rawPid = (line.productId || "").toString();
        if (!line.isCustomNote && !rawPid.startsWith("custom_parchi_note_") && mongoose.Types.ObjectId.isValid(rawPid)) {
          neededPids.add(rawPid);
        }
      }
    }

    if (hasCombos) {
      const shopDoc = await Shop.findById(shopId)
        .select('name isOpen acceptsPreOrders upiId deliveryEnabledByAdmin deliveryActive deliveryFee coinsRedeemEnabled coinsEarnEnabled inventoryMode inventory combos')
        .lean();
      if (!shopDoc) throw new Error("Shop not found");
      shop = shopDoc;

      for (const line of (items || [])) {
        if (line.isCombo) {
          const comboId = (line.comboId || line.productId || "").toString();
          const combo = (shop.combos || []).find(c => c._id.toString() === comboId);
          if (combo && Array.isArray(combo.productIds)) {
            for (const p of combo.productIds) {
              const pid = (typeof p === 'object' && p?._id) ? p._id.toString() : p.toString();
              if (mongoose.Types.ObjectId.isValid(pid)) neededPids.add(pid);
            }
          }
        }
      }

      if (neededPids.size > 0) {
        const masterDocs = await MasterProduct.find({ _id: { $in: Array.from(neededPids) } })
          .select('name image qnty brand category subCategory emoji mrp gstRate hsnCode')
          .lean();
        for (const doc of masterDocs) {
          productMap.set(doc._id.toString(), doc);
        }
      }
    } else {
      // Standard order (no combos): query filtered Shop inventory and MasterProducts in parallel!
      const neededObjectIds = Array.from(neededPids).map(id => new mongoose.Types.ObjectId(id));
      const [shopDoc, masterDocs] = await Promise.all([
        Shop.findOne(
          { _id: shopId },
          {
            name: 1,
            isOpen: 1,
            acceptsPreOrders: 1,
            upiId: 1,
            gst: 1,
            gstBillingMode: 1,
            deliveryEnabledByAdmin: 1,
            deliveryActive: 1,
            deliveryFee: 1,
            coinsRedeemEnabled: 1,
            coinsEarnEnabled: 1,
            inventoryMode: 1,
            combos: 1,
            inventory: {
              $filter: {
                input: "$inventory",
                as: "inv",
                cond: { $in: ["$$inv.product", neededObjectIds] }
              }
            }
          }
        ).lean(),
        neededPids.size > 0
          ? MasterProduct.find({ _id: { $in: Array.from(neededPids) } })
            .select('name image qnty brand category subCategory emoji mrp gstRate hsnCode')
            .lean()
          : []
      ]);
      if (!shopDoc) throw new Error("Shop not found");
      shop = shopDoc;
      for (const doc of masterDocs) {
        productMap.set(doc._id.toString(), doc);
      }
    }

    for (const inv of (shop.inventory || [])) {
      if (!inv?.product) continue;
      const pidStr = (typeof inv.product === 'object' && inv.product?._id)
        ? inv.product._id.toString()
        : String(inv.product);
      const prodDoc = productMap.get(pidStr) || (typeof inv.product === 'object' ? inv.product : null);
      if (prodDoc) {
        invByProductId[pidStr] = { ...inv, product: prodDoc };
      }
    }
  }

  let itemTotal = 0;
  const trustedItems = [];
  for (const line of (items || [])) {
    // 🎁 COMBO PACK LINE ITEM
    if (line.isCombo) {
      const comboId = (line.comboId || line.productId || "").toString();
      const combo = (shop.combos || []).find(c => c._id.toString() === comboId);
      if (!combo) throw new Error("Combo offer not found or no longer available.");
      if (combo.isActive === false) throw new Error(`Combo "${combo.name}" is currently paused.`);

      const rawPids = Array.isArray(combo.productIds) ? combo.productIds : [];
      if (rawPids.length === 0) throw new Error(`Combo "${combo.name}" has no products.`);

      let comboRegularTotal = 0;
      const verifiedComboItems = [];

      for (const p of rawPids) {
        const pid = (typeof p === 'object' && p?._id) ? p._id.toString() : p.toString();
        const inv = invByProductId[pid];
        if (!inv) throw new Error(`Product in combo "${combo.name}" is not in shop inventory.`);
        if (inv.inStock === false) throw new Error(`Product "${inv.product?.name || 'Item'}" in combo "${combo.name}" is currently out of stock.`);
        if (shop.inventoryMode === 'stock_count' && Number(inv.stockCount || 0) <= 0) {
          throw new Error(`Product "${inv.product?.name || 'Item'}" in combo "${combo.name}" is currently out of stock.`);
        }
        const itemPrice = Number(inv.sellingPrice) || Number(inv.product?.mrp) || 0;
        comboRegularTotal += itemPrice;
        verifiedComboItems.push({
          productId: pid,
          name: inv.product?.name || (typeof p === 'object' && p?.name) || line.name || "Item",
          image: inv.product?.image || (typeof p === 'object' && p?.image) || "",
          qnty: inv.product?.qnty || (typeof p === 'object' && p?.qnty) || "",
          brand: inv.product?.brand || (typeof p === 'object' && p?.brand) || "",
          price: itemPrice
        });
      }

      const trustedComboPrice = (Number(combo.comboPrice) > 0) ? Number(combo.comboPrice) : comboRegularTotal;
      const qty = Math.max(1, Math.floor(Number(line.qty) || 1));
      itemTotal += trustedComboPrice * qty;

      trustedItems.push({
        isCombo: true,
        comboId: combo._id.toString(),
        name: combo.name || line.name || "Combo Pack",
        emoji: combo.emoji || '🎁',
        qty,
        price: trustedComboPrice,
        regularPrice: comboRegularTotal,
        savings: Math.max(0, comboRegularTotal - trustedComboPrice),
        comboItems: verifiedComboItems
      });
      continue;
    }

    // 📝 CUSTOM PARCHI NOTE LINE ITEM (priced at counter by shopkeeper)
    const rawPid = (line.productId || "").toString();
    if (line.isCustomNote || rawPid.startsWith("custom_parchi_note_")) {
      const qty = Math.max(1, Math.floor(Number(line.qty) || 1));
      const cleanNote = String(line.noteText || line.name || "").trim().slice(0, 300);
      const displayName = String(line.name || (cleanNote ? `📝 Special Note: "${cleanNote}"` : "📝 Special Note")).trim().slice(0, 300);
      trustedItems.push({
        productId: rawPid || `custom_parchi_note_${Date.now()}`,
        isCustomNote: true,
        noteText: cleanNote,
        name: displayName,
        qty,
        price: 0,
        image: "",
        qnty: "Priced at counter",
        brand: "Custom Parchi Request",
        emoji: "📝",
      });
      continue;
    }

    // Standard Individual Product
    const pid = rawPid;
    const qty = Math.max(1, Math.floor(Number(line.qty) || 1));
    const inv = invByProductId[pid];
    if (!inv) throw new Error(`Product ${pid} not in shop inventory`);
    if (inv.inStock === false) throw new Error(`Product ${inv.product?.name || 'Item'} is currently out of stock.`);
    if (shop.inventoryMode === 'stock_count' && Number(inv.stockCount || 0) < qty) {
      const avail = Math.max(0, Number(inv.stockCount || 0));
      throw new Error(avail <= 0
        ? `Product ${inv.product?.name || 'Item'} is currently out of stock.`
        : `Only ${avail} left for ${inv.product?.name || 'Item'}.`);
    }
    const price = Number(inv.sellingPrice) || Number(inv.product?.mrp) || 0;
    itemTotal += price * qty;
    const gstMeta = resolveItemGstMeta({
      itemGstRate: inv.gstRate,
      itemHsnCode: inv.hsnCode,
      masterGstRate: inv.product?.gstRate,
      masterHsnCode: inv.product?.hsnCode,
      category: inv.product?.category || '',
      subCategory: inv.product?.subCategory || '',
      name: line.name || inv.product?.name || '',
    });
    trustedItems.push({
      productId: pid,
      name: line.name || inv.product?.name || "",
      qty,
      price,
      gstRate: gstMeta.gstRate,
      hsnCode: gstMeta.hsnCode,
      // Snapshot display metadata so the order card can render images later
      // even if the master catalog item is renamed / removed.
      image: inv.product?.image || "",
      qnty: inv.product?.qnty || "",
      brand: inv.product?.brand || "",
      emoji: inv.product?.emoji || "🛒",
    });
  }

  // Coins: dynamically governed by CoinConfig + shop.coinsRedeemEnabled.
  // If disabled globally or for this shop, actualCoinsUsed is strictly 0.
  const coinConfig = await getCoinConfig();
  const { actualCoinsUsed, coinDiscount } = computeCoinRedemption(itemTotal, coinsUsed, coinConfig, shop);
  const finalAmount = Math.max(0, Number((itemTotal - coinDiscount).toFixed(2)));

  return { itemTotal, coinDiscount, finalAmount, trustedItems, coinsUsed: actualCoinsUsed, shop };
};

// Haversine distance in kilometres between two [lng, lat] pairs.
const haversineKm = (lng1, lat1, lng2, lat2) => {
  const R = 6371; // earth radius, km
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
};

// Shared delivery validator for both Cart checkout (/orders) and Parchi bills (/parchis/:id/accept-bill).
const validateDeliveryOrder = (shop, itemTotal, rawDeliveryAddress) => {
  if (!shop?.deliveryEnabledByAdmin || !shop?.deliveryActive) {
    return { ok: false, error: "Home delivery is currently not available for this shop." };
  }
  const minOrder = Number(shop.deliveryMinOrder) || 0;
  if (minOrder > 0 && Number(itemTotal || 0) < minOrder) {
    return { ok: false, error: `Minimum order for home delivery is ₹${minOrder}.` };
  }
  const rawAddr = rawDeliveryAddress && typeof rawDeliveryAddress === 'object' ? rawDeliveryAddress : {};
  const cleanLine1 = String(rawAddr.line1 || '').trim();
  if (!cleanLine1) {
    return { ok: false, error: "Please enter your delivery address." };
  }
  const addrLat = Number(rawAddr.latitude);
  const addrLng = Number(rawAddr.longitude);
  const hasAddrCoords =
    rawAddr.latitude !== null && rawAddr.latitude !== undefined && rawAddr.latitude !== '' &&
    rawAddr.longitude !== null && rawAddr.longitude !== undefined && rawAddr.longitude !== '' &&
    Number.isFinite(addrLat) && Number.isFinite(addrLng) &&
    Math.abs(addrLat) <= 90 && Math.abs(addrLng) <= 180 &&
    !(addrLat === 0 && addrLng === 0);
  if (!hasAddrCoords) {
    return { ok: false, error: "Please detect GPS or pin your location on the map for home delivery." };
  }

  const shopCoords = Array.isArray(shop.location?.coordinates) ? shop.location.coordinates : null;
  const hasShopCoords = Boolean(
    shopCoords && shopCoords.length === 2 &&
    Number.isFinite(shopCoords[0]) && Number.isFinite(shopCoords[1])
  );
  const maxKm = Number(shop.deliveryMaxDistanceKm) || 3;
  if (hasShopCoords) {
    const distKm = haversineKm(shopCoords[0], shopCoords[1], addrLng, addrLat);
    if (distKm > maxKm) {
      return {
        ok: false,
        error: `Your address is ${distKm.toFixed(1)} km away. This shop delivers within ${maxKm} km only.`
      };
    }
  } else {
    const addrPin = String(rawAddr.pincode || '').trim();
    const shopPin = String(shop.pincode || '').trim();
    const serviceable = Array.isArray(shop.serviceablePincodes) ? shop.serviceablePincodes.map(p => String(p).trim()) : [];
    if (addrPin && shopPin && addrPin !== shopPin && !serviceable.includes(addrPin)) {
      return { ok: false, error: `Delivery is not available for pincode ${addrPin}.` };
    }
  }

  return {
    ok: true,
    deliveryFee: Number(shop.deliveryFee) || 0,
    sanitizedAddress: {
      label: String(rawAddr.label || 'Home').slice(0, 40),
      line1: cleanLine1.slice(0, 200),
      line2: String(rawAddr.line2 || '').trim().slice(0, 200),
      landmark: String(rawAddr.landmark || '').trim().slice(0, 200),
      pincode: String(rawAddr.pincode || '').trim().slice(0, 12),
      phone: String(rawAddr.phone || '').replace(/\D/g, '').slice(-10),
      latitude: addrLat,
      longitude: addrLng,
    },
  };
};

// --- ORDER ROUTES ---
// Fields the client is allowed to set on a new order. status / paymentStatus /
// totalAmount are computed server-side — the old behaviour spread req.body
// straight into the model, so a client could POST status="Picked Up ✅",
// paymentStatus="Paid", totalAmount=0 and bypass payment entirely. userId is
// NOT in this list — it comes from the bearer-token session (req.user._id) so
// callers can't impersonate other users.
const ORDER_CREATE_WRITABLE = [
  'shopId', 'items', 'imageUrl', 'paymentMethod', 'upiTransactionId',
  'pickupTime', 'isUrgent',
  'fulfillmentType', 'deliveryAddress', 'deliveryFee',
];

const validateUpiTransactionId = (raw) => {
  const clean = String(raw || '').trim().replace(/\s+/g, '').toUpperCase();
  if (!clean) {
    return { ok: false, error: "Please enter the UPI Transaction ID / 12-digit UTR number from your payment app." };
  }
  if (!/^[A-Z0-9_-]{8,45}$/.test(clean)) {
    return { ok: false, error: "Transaction ID / UTR should be 8 to 45 characters (letters or digits only, no spaces)." };
  }
  if (/^(.)\1+$/.test(clean) || clean === '12345678' || clean === '1234567890' || clean === '123456789012') {
    return { ok: false, error: "Please enter the real UPI Transaction ID / UTR shown on your payment receipt." };
  }
  return { ok: true, value: clean };
};

// 🔐 Bearer-token gated. The old route was unauth'd, so anyone could POST an
// order on any user's behalf, drain their coins, or attribute it to any shop.
// userId now comes from the session, not the body.
app.post("/orders", requireUser, async (req, res) => {
  // Track any coin debit so we can refund it if the order save later fails.
  // Coin deduction happens server-side and atomically — guarded $inc so the
  // balance never goes negative even under concurrent checkout attempts.
  let coinRefund = null;
  try {
    const body = pickFields(req.body || {}, ORDER_CREATE_WRITABLE);
    const userId = req.user._id;

    if (!body.shopId || !mongoose.Types.ObjectId.isValid(body.shopId)) {
      return res.status(400).json({ error: "Valid shopId required." });
    }
    if (!Array.isArray(body.items) || body.items.length === 0) {
      return res.status(400).json({ error: "items array required." });
    }
    // paymentMethod is required and limited to the two supported flows.
    // Anything else (legacy "COD" callers, missing field) is rejected so the
    // frontend can't accidentally book an order in a state the shop UI can't
    // settle from.
    const method = String(body.paymentMethod || '').toUpperCase();
    if (!['UPI', 'POP'].includes(method)) {
      return res.status(400).json({ error: "paymentMethod must be 'UPI' or 'POP'." });
    }
    body.paymentMethod = method;
    // Validate pickupTime: must be in the next 24h if set, never in the past.
    if (body.pickupTime) {
      const dt = new Date(body.pickupTime);
      const now = Date.now();
      if (Number.isNaN(dt.getTime()) || dt.getTime() < now - 60_000 || dt.getTime() > now + 24 * 60 * 60 * 1000) {
        return res.status(400).json({ error: "pickupTime must be within the next 24 hours." });
      }
    }

    // Recompute price + items from the shop's actual inventory (0ms if cached in memory).
    // Frontend prices/totals are NEVER trusted — we always recompute server-side.
    const { itemTotal, finalAmount, trustedItems, coinsUsed: actualCoinsUsed, shop } =
      await computeTrustedTotal(body.shopId, body.items, req.body.coinsUsed);

    if (!shop) {
      return res.status(404).json({ error: "Shop not found." });
    }
    if (!shop.isOpen && shop.acceptsPreOrders === false) {
      return res.status(400).json({ error: "This shop is closed and is not accepting pre-orders right now." });
    }

    // If UPI is chosen, the shop must have a UPI ID on file AND customer must
    // provide a valid non-duplicate Transaction ID / UTR before coin debit.
    let verifiedUpiTxnId = '';
    if (method === 'UPI') {
      if (!shop.upiId || !String(shop.upiId).includes('@')) {
        return res.status(400).json({ error: "This shop has not set a UPI ID — please choose Cash on Delivery / Pay on Shop instead." });
      }
      const utrCheck = validateUpiTransactionId(body.upiTransactionId);
      if (!utrCheck.ok) {
        return res.status(400).json({ error: utrCheck.error });
      }
      const dupUtr = await Order.findOne({
        shopId: body.shopId,
        upiTransactionId: utrCheck.value,
        status: { $not: /❌/ },
      }).select('_id').lean();
      if (dupUtr) {
        return res.status(409).json({
          error: "This UPI Transaction ID / UTR has already been used for an order at this store. Please check your payment receipt.",
        });
      }
      verifiedUpiTxnId = utrCheck.value;
    }

    // Validate Home Delivery eligibility, minimum order, required GPS/map pin,
    // and delivery radius BEFORE deducting coins so a failed check never debits coins.
    const isDelivery = body.fulfillmentType === 'DELIVERY';
    let safeDeliveryFee = 0;
    let deliveryOtp = '';
    let sanitizedDeliveryAddress = undefined;
    if (isDelivery) {
      const check = validateDeliveryOrder(shop, itemTotal, body.deliveryAddress);
      if (!check.ok) {
        return res.status(400).json({ error: check.error });
      }
      sanitizedDeliveryAddress = check.sanitizedAddress;
      safeDeliveryFee = check.deliveryFee;
      deliveryOtp = String(Math.floor(1000 + Math.random() * 9000));
    }

    if (actualCoinsUsed > 0) {
      const r = await User.updateOne(
        { _id: userId, coins: { $gte: actualCoinsUsed } },
        { $inc: { coins: -actualCoinsUsed } }
      );
      if (r.matchedCount === 0) {
        return res.status(400).json({ error: "Insufficient coin balance." });
      }
      coinRefund = { userId, amount: actualCoinsUsed };
    }

    // paymentStatus depends on method:
    //   UPI → 'PendingVerification' (shop must confirm receipt via mark-paid)
    //   POP → 'Unpaid' (flips to Paid when shop marks Picked Up ✅)
    const initialPaymentStatus = method === 'UPI' ? 'PendingVerification' : 'Unpaid';
    const initialStatus = "Pending"; // server-controlled — never trust client

    const finalOrderAmount = Math.max(0, Number((finalAmount + safeDeliveryFee).toFixed(2)));
    const onlineGst = computeInclusiveGstSummary(
      trustedItems,
      finalAmount,
      shop.gstBillingMode || 'NONE',
      shop.gst || ''
    );

    const o = new Order({
      ...body,
      userId,
      items: onlineGst.items,
      totalAmount: finalOrderAmount,
      gstSummary: onlineGst.gstSummary,
      deliveryFee: safeDeliveryFee,
      fulfillmentType: isDelivery ? 'DELIVERY' : 'PICKUP',
      deliveryAddress: isDelivery ? sanitizedDeliveryAddress : undefined,
      deliveryOtp,
      coinsUsed: actualCoinsUsed,
      status: initialStatus,
      paymentStatus: initialPaymentStatus,
      upiTransactionId: verifiedUpiTxnId,
      isUrgent: Boolean(body.isUrgent),
      statusHistory: [{ status: initialStatus, at: new Date() }],
    });
    await o.save();

    const shortId = o._id.toString().slice(-5).toUpperCase();

    // ⚡ Respond to the customer immediately (<150ms checkout!)
    res.json(o);

    // Fire parchi update, shop & customer notifications, SSE, and soundbox in the background
    setImmediate(async () => {
      // Mark parchi as processed in background (never blocks customer checkout response)
      try {
        const parchiId = req.body.parchiId;
        if (parchiId && mongoose.Types.ObjectId.isValid(parchiId)) {
          await Parchi.updateOne({ _id: parchiId }, { $set: { status: 'processed' } });
        } else if (req.body.imageUrl) {
          await Parchi.updateOne(
            { imageUrl: req.body.imageUrl, shopId: String(body.shopId), userId: String(userId) },
            { $set: { status: 'processed' } }
          );
        }
      } catch (pe) {
        console.warn("Background parchi update error:", pe.message);
      }
      try {
        const { title: shopTitle, message: shopMessage } = buildNewOrderShopNotif(shortId, o.totalAmount, o.isUrgent, o.pickupTime);
        await Notification.create({
          shopId: o.shopId,
          orderId: o._id,
          type: 'new_order',
          title: shopTitle,
          message: shopMessage,
        });
        await sendPushNotification(o.shopId, shopTitle, shopMessage);
      } catch (e) {
        console.log("Shop placement notification skipped:", e.message);
      }

      if (o.userId && mongoose.Types.ObjectId.isValid(o.userId)) {
        const { type, title, message } = orderNotificationFor(initialStatus, shortId);
        try {
          await Notification.create({
            userId: o.userId,
            orderId: o._id,
            type,
            title,
            message,
          });
          await sendPushNotification(o.userId, title, message);
        } catch (notifErr) {
          console.log("Customer placement notification skipped:", notifErr.message);
        }
      }

      notifyShopSSE(String(o.shopId), 'refresh_orders');
      if (o.userId) {
        notifyUserSSE(String(o.userId), 'refresh_orders');
      }

      // 🔊 Real-Time Soundbox Announcement: Order Amount & Item Count
      notifySoundbox({
        shopId: o.shopId,
        amount: o.totalAmount,
        itemCount: o.items ? o.items.length : 1,
        totalQuantity: o.items ? o.items.reduce((sum, it) => sum + (Number(it.qty) || 1), 0) : 1,
        orderId: `ORD-${shortId}`,
        paymentMethod: o.paymentMethod || 'POP',
      }).catch((e) => console.error("[Soundbox MQTT] Order placement notify error:", e.message));
    });
  } catch (err) {
    if (coinRefund) {
      try { await User.findByIdAndUpdate(coinRefund.userId, { $inc: { coins: coinRefund.amount } }); }
      catch (refundErr) { console.error("Coin refund after failed order failed:", refundErr.message); }
    }
    res.status(500).json({ error: err.message });
  }
});

// 🔊 Direct Test Endpoint for Hardware Soundbox (ESP32)
// Call with POST /shops/:shopId/test-soundbox
// Body (optional): { "type": "order" | "parchi", "amount": 350, "itemCount": 2 }
app.post("/shops/:shopId/test-soundbox", async (req, res) => {
  try {
    const { shopId } = req.params;
    const { type = 'order', amount = 350, itemCount = 2, totalQuantity = 3, paymentMethod = 'POP', customerName = 'Customer' } = req.body || {};

    if (!shopId) return res.status(400).json({ error: "shopId required" });

    let success = false;
    if (type === 'parchi') {
      success = await notifyParchiSoundbox({
        shopId,
        customerName,
        parchiId: `PARCHI-${Date.now().toString().slice(-4)}`
      });
    } else {
      success = await notifySoundbox({
        shopId,
        amount,
        itemCount,
        totalQuantity,
        orderId: `ORD-${Date.now().toString().slice(-5)}`,
        paymentMethod
      });
    }

    res.json({
      success,
      type,
      shopId,
      status: getSoundboxClientStatus(),
      message: `Soundbox test ${type} notification sent to shop ${shopId}`
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin-only firehose, capped at 500 rows. Used by the AdminDashboard global
// orders tab. The user/shop populates exclude their password fields via the
// `select:false` set on the schema. Old behaviour returned every order ever,
// fully populated, with no auth — a real outage waiting to happen.
app.get("/orders", requireAdmin, async (req, res) => {
  try {
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 200));
    const orders = await Order.find()
      .populate('userId', 'name phone pincode coins')
      .populate('shopId', 'name phone pincode')
      .sort({ createdAt: -1 })
      .limit(limit);
    res.json(orders);
  } catch (err) { res.status(500).json({ error: "Failed to fetch orders" }); }
});

// Slim per-shop feed for the ShopDashboard. The old behaviour was for every
// shop dashboard to poll GET /orders every 10s, pulling every order on the
// platform, populating it, and filtering client-side — leaking other shops'
// orders and growing linearly with platform volume. This scopes to one shop.
app.get("/orders/shop/:shopId", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const orders = await Order.find({ shopId: req.params.shopId })
      .populate('userId', 'name phone')
      // re-populate shopId so frontend code that reads order.shopId.name still works
      .populate('shopId', 'name phone pincode fullAddress upiId gst')
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    res.json(orders);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch shop orders" });
  }
});

// Slim per-user feed for the customer feed's "Buy It Again" widget. The old
// approach was to fetch /orders (every order, every user, populated) and filter
// client-side — this avoids the global scan and the populate join.
// Bearer-token gated — :userId must match the session. Previously unauth'd,
// which let any visitor dump another customer's full order history by ID.
app.get("/orders/user/:userId", requireUser, async (req, res) => {
  try {
    if (req.user._id.toString() !== req.params.userId) {
      return res.status(403).json({ error: "Not your orders" });
    }
    // Populate just the shop fields the OrdersPage card needs — keeps the
    // payload small while still letting the customer see who they ordered from.
    const orders = await Order.find({ userId: req.params.userId })
      .populate('shopId', 'name phone pincode fullAddress upiId shopImage gst')
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    res.json(orders);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// 🛡️ THE BULLETPROOF ORDER UPDATE ROUTE
// 🔐 Shop-only status updates. requireShop verifies the bearer token and
// attaches req.shop. Ownership is checked inside (shop can only mutate its
// own orders). Cancellation is rejected here — must go through the dedicated
// /shop-cancel endpoint so refunds always fire.
//
// Status transitions are validated against an allowed-predecessors graph so a
// shop can't jump straight from Pending → "Picked Up ✅" (which would trigger
// the loyalty-coin payout before any preparation happens). Anything outside
// the graph is rejected with 400.
// Allowed forward transitions per status. Status strings here must match
// EXACTLY what the shop dashboard sends (matters for emojis + spacing — the
// "Ready to Collect 🛍️" label is verbatim from OrdersTab.jsx).
const ORDER_STATUS_GRAPH = {
  'Pending': ['Accepted 👨‍🍳'],
  'Accepted 👨‍🍳': ['Packing 📦', 'Ready to Collect 🛍️', 'Out for Delivery 🛵', 'Picked Up ✅', 'Delivered ✅'],
  'Packing 📦': ['Ready to Collect 🛍️', 'Out for Delivery 🛵', 'Picked Up ✅', 'Delivered ✅'],
  'Ready to Collect 🛍️': ['Out for Delivery 🛵', 'Picked Up ✅', 'Delivered ✅'],
  'Out for Delivery 🛵': ['Delivered ✅'],
  'Picked Up ✅': [],
  'Delivered ✅': [], // terminal state
};
const isValidOrderTransition = (from, to) => {
  if (!to || typeof to !== 'string') return false;
  if (to === from) return true; // no-op PATCH (e.g. resending current state) is fine
  const allowed = ORDER_STATUS_GRAPH[from] || [];
  return allowed.includes(to);
};

// Shared customer notification + SSE fanout when an order status moves forward.
const notifyOrderStatusChange = async (order, nextStatus) => {
  if (order.userId && mongoose.Types.ObjectId.isValid(order.userId)) {
    try {
      const shortId = order._id.toString().slice(-5).toUpperCase();
      const { type, title, message } = orderNotificationFor(nextStatus, shortId);
      await Notification.create({
        userId: order.userId,
        orderId: order._id,
        type,
        title,
        message,
      });
      await sendPushNotification(order.userId, title, message);
    } catch (notifErr) {
      console.log("Notification skipped:", notifErr.message);
    }
  }
  notifyUserSSE(String(order.userId), 'refresh_orders');
  notifyShopSSE(String(order.shopId), 'refresh_orders');
  if (order.assignedRiderId) {
    notifyRiderSSE(String(order.assignedRiderId), 'refresh_orders');
  }
};

// Shared OTP handover completion used by both Shopkeeper and Rider delivery routes.
const completeDeliveryOrderWithOtp = async (order, enteredOtp) => {
  if (!order) {
    const err = new Error("Order not found");
    err.status = 404;
    throw err;
  }
  if (order.status?.includes('✅') || order.status?.includes('❌')) {
    const err = new Error("Order is already closed.");
    err.status = 400;
    throw err;
  }
  if (order.fulfillmentType !== 'DELIVERY' || !order.deliveryOtp) {
    const err = new Error("This order does not use delivery OTP handover.");
    err.status = 400;
    throw err;
  }
  const cleanOtp = String(enteredOtp || '').trim();
  if (!cleanOtp) {
    const err = new Error("Please enter the 4-digit Delivery OTP.");
    err.status = 400;
    throw err;
  }
  if (String(order.deliveryOtp || '').trim() !== cleanOtp) {
    const err = new Error("Incorrect Delivery OTP! Please ask the customer for the correct 4-digit code.");
    err.status = 400;
    throw err;
  }

  const nextStatus = "Delivered ✅";
  if (!order.coinsAwarded) {
    const safeAmount = Number(order.totalAmount) || 0;
    const [coinConfig, orderShop] = await Promise.all([
      getCoinConfig(),
      Shop.findById(order.shopId).select('coinsEarnEnabled').lean()
    ]);
    const earnedCoins = computeOnlineEarnedCoins(safeAmount, coinConfig, orderShop);
    const claim = await Order.updateOne(
      { _id: order._id, coinsAwarded: { $ne: true } },
      { $set: { coinsAwarded: true, coinsEarned: earnedCoins } }
    );
    if (claim.modifiedCount === 1) {
      order.coinsAwarded = true;
      order.coinsEarned = earnedCoins;
      if (earnedCoins > 0 && order.userId && mongoose.Types.ObjectId.isValid(order.userId)) {
        await User.findByIdAndUpdate(order.userId, { $inc: { coins: earnedCoins } });
      }
    }
  }

  // In cash on delivery / POP, handover marks the order Paid
  if (order.paymentMethod === 'POP' && order.paymentStatus !== 'Paid') {
    order.paymentStatus = 'Paid';
  }

  const now = new Date();
  order.statusHistory = [...(order.statusHistory || []), { status: nextStatus, at: now }];
  order.status = nextStatus;
  order.deliveredAt = now;
  await order.save();
  await notifyOrderStatusChange(order, nextStatus);
  return order;
};

app.patch("/orders/:id", requireShop, async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found" });
    if (order.shopId.toString() !== req.shop._id.toString()) {
      return res.status(403).json({ error: "Not your order" });
    }
    if (order.status?.includes('✅') || order.status?.includes('❌')) {
      return res.status(400).json({ error: "Order is already closed." });
    }
    const nextStatus = req.body?.status;
    if (!nextStatus) return res.status(400).json({ error: "status required" });
    if (/cancel|reject/i.test(nextStatus)) {
      return res.status(400).json({ error: "Use POST /orders/:id/shop-cancel to cancel — keeps refunds consistent" });
    }
    if (!isValidOrderTransition(order.status, nextStatus)) {
      return res.status(400).json({
        error: `Cannot move order from "${order.status}" to "${nextStatus}".`,
      });
    }
    if (order.fulfillmentType === 'DELIVERY') {
      if (nextStatus === 'Delivered ✅' || nextStatus === 'Picked Up ✅') {
        return res.status(400).json({
          error: "Delivery orders must be completed by verifying the customer's 4-digit Delivery OTP.",
        });
      }
    } else if (nextStatus === 'Out for Delivery 🛵') {
      return res.status(400).json({
        error: "Cannot mark a Store Pickup order as Out for Delivery.",
      });
    }

    // Option B: Deduct stockCount the moment an order leaves 'Pending' (shop accepts).
    if (order.status === 'Pending' && nextStatus !== 'Pending' && !order.stockDeducted) {
      const stockClaim = await Order.updateOne(
        { _id: order._id, status: 'Pending', stockDeducted: { $ne: true } },
        { $set: { stockDeducted: true } }
      );
      if (stockClaim.modifiedCount === 1) {
        try {
          const { deductedEntries } = await adjustShopStockForItems(order.shopId, order.items, -1);
          order.stockDeducted = true;
          order.stockDeductedItems = deductedEntries;
        } catch (stockErr) {
          console.error('Order accept stock deduction failed:', stockErr.message);
        }
      }
    }

    // Final pickup → award loyalty coins (1 coin per ₹10 spent). Match both the
    // new "Picked Up ✅" status and the legacy "Delivered ✅" so older orders
    // still in flight at deploy time keep working. Idempotent: the coinsAwarded
    // flag is set atomically via a conditional update — if two PATCHes race or
    // the shop toggles status back-and-forth, coins are credited at most once.
    const isFinalNow = nextStatus === "Picked Up ✅" || nextStatus === "Delivered ✅";
    if (isFinalNow && !order.coinsAwarded) {
      const safeAmount = Number(order.totalAmount) || 0;
      const [coinConfig, orderShop] = await Promise.all([
        getCoinConfig(),
        Shop.findById(order.shopId).select('coinsEarnEnabled').lean()
      ]);
      const earnedCoins = computeOnlineEarnedCoins(safeAmount, coinConfig, orderShop);
      const claim = await Order.updateOne(
        { _id: order._id, coinsAwarded: { $ne: true } },
        { $set: { coinsAwarded: true, coinsEarned: earnedCoins } }
      );
      if (claim.modifiedCount === 1) {
        order.coinsAwarded = true;
        order.coinsEarned = earnedCoins;
        if (earnedCoins > 0 && order.userId && mongoose.Types.ObjectId.isValid(order.userId)) {
          await User.findByIdAndUpdate(order.userId, { $inc: { coins: earnedCoins } });
        }
      }
    }

    // POP orders flip to Paid when the customer takes possession — that's the
    // moment the shop has the cash in hand. UPI orders are flipped separately
    // by POST /orders/:id/mark-paid the moment the shop confirms receipt.
    if (isFinalNow && order.paymentMethod === 'POP' && order.paymentStatus !== 'Paid') {
      order.paymentStatus = 'Paid';
    }

    // Optional rider assignment when dispatching or updating a delivery order.
    if (order.fulfillmentType === 'DELIVERY' && req.shop.canUseDeliveryStaff) {
      const reqRiderId = req.body?.assignedRiderId;
      if (reqRiderId) {
        const rider = (req.shop.deliveryPartners || []).find(
          p => p._id.toString() === String(reqRiderId) && p.isActive !== false
        );
        if (!rider) {
          return res.status(400).json({ error: "Selected delivery boy is not active or not found." });
        }
        order.assignedRiderId = rider._id;
        order.assignedRiderName = rider.name;
        order.assignedRiderPhone = rider.phone;
        order.assignedAt = new Date();
      } else if (nextStatus === 'Out for Delivery 🛵' && !order.assignedRiderId) {
        const activeRiders = (req.shop.deliveryPartners || []).filter(p => p.isActive !== false);
        if (activeRiders.length === 1) {
          order.assignedRiderId = activeRiders[0]._id;
          order.assignedRiderName = activeRiders[0].name;
          order.assignedRiderPhone = activeRiders[0].phone;
          order.assignedAt = new Date();
        }
      }
    }

    if (nextStatus !== order.status) {
      order.statusHistory = [...(order.statusHistory || []), { status: nextStatus, at: new Date() }];
    }
    order.status = nextStatus;
    await order.save();
    await notifyOrderStatusChange(order, nextStatus);
    res.json(order);
  } catch (err) {
    console.error("Backend Status Update Error:", err);
    res.status(500).json({ error: err.message });
  }
});

// 🔐 Verify 4-Digit Delivery OTP for Handover
app.post("/orders/:id/verify-delivery-otp", requireShop, async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found" });
    if (order.shopId.toString() !== req.shop._id.toString()) {
      return res.status(403).json({ error: "Not your order" });
    }
    const updated = await completeDeliveryOrderWithOtp(order, req.body?.otp);
    res.json({ success: true, order: updated });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error("Backend Verify Delivery OTP Error:", err);
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 🛵 DELIVERY STAFF (SHOP, RIDER & ADMIN PORTALS)
// ==========================================

const stripRiderSensitiveOrderFields = (orderDoc) => {
  if (!orderDoc) return orderDoc;
  const obj = typeof orderDoc.toObject === 'function' ? orderDoc.toObject() : { ...orderDoc };
  obj.hasDeliveryOtp = Boolean(obj.deliveryOtp);
  delete obj.deliveryOtp;
  return obj;
};

const getEffectiveDeliveryDate = (order) => {
  if (order.deliveredAt) return new Date(order.deliveredAt);
  const hist = Array.isArray(order.statusHistory)
    ? [...order.statusHistory].reverse().find(h => h.status === 'Delivered ✅')
    : null;
  if (hist?.at) return new Date(hist.at);
  return new Date(order.createdAt || Date.now());
};

// Shared aggregator so Shop, Rider, and Admin views always compute identical delivery & COD stats.
const computeRiderStatsMap = (orders) => {
  const { start: istStart, end: istEnd } = getIstDayBounds();
  const map = new Map();
  const ensure = (rid) => {
    const key = String(rid);
    if (!map.has(key)) {
      map.set(key, {
        activeCount: 0,
        deliveredTodayCount: 0,
        totalDeliveredCount: 0,
        codTodayAmount: 0,
        codTodayCount: 0,
        codUnsettledAmount: 0,
        codUnsettledCount: 0,
        codSettledAmount: 0,
        codSettledTodayAmount: 0,
      });
    }
    return map.get(key);
  };

  for (const o of orders || []) {
    if (!o.assignedRiderId || o.fulfillmentType !== 'DELIVERY') continue;
    const stats = ensure(o.assignedRiderId);
    const status = String(o.status || '');
    const amount = Number(o.totalAmount) || 0;

    if (!status.includes('✅') && !status.includes('❌')) {
      stats.activeCount += 1;
      continue;
    }

    if (status === 'Delivered ✅') {
      stats.totalDeliveredCount += 1;
      const dAt = getEffectiveDeliveryDate(o);
      const isToday = dAt >= istStart && dAt < istEnd;
      if (isToday) stats.deliveredTodayCount += 1;

      if (o.paymentMethod === 'POP') {
        if (isToday) {
          stats.codTodayAmount += amount;
          stats.codTodayCount += 1;
        }
        if (o.codSettledWithShop) {
          stats.codSettledAmount += amount;
          const sAt = o.codSettledAt ? new Date(o.codSettledAt) : dAt;
          if (sAt >= istStart && sAt < istEnd) {
            stats.codSettledTodayAmount += amount;
          }
        } else {
          stats.codUnsettledAmount += amount;
          stats.codUnsettledCount += 1;
        }
      }
    }
  }
  return map;
};

// Shop: List own delivery boys + live delivery & COD cash stats
app.get("/shops/:shopId/riders", requireShop, async (req, res) => {
  try {
    if (req.params.shopId !== req.shop._id.toString()) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const [shop, deliveryOrders] = await Promise.all([
      Shop.findById(req.params.shopId).select('canUseDeliveryStaff deliveryEnabledByAdmin deliveryActive deliveryPartners').lean(),
      Order.find({
        shopId: req.params.shopId,
        fulfillmentType: 'DELIVERY',
        assignedRiderId: { $ne: null },
      }).select('assignedRiderId fulfillmentType status paymentMethod totalAmount deliveredAt codSettledWithShop codSettledAt statusHistory createdAt').lean(),
    ]);
    if (!shop) return res.status(404).json({ error: "Shop not found" });

    const statsMap = computeRiderStatsMap(deliveryOrders);
    const riders = (shop.deliveryPartners || []).map(p => {
      const clean = sanitizeRider(p);
      return {
        ...clean,
        stats: statsMap.get(String(p._id)) || {
          activeCount: 0,
          deliveredTodayCount: 0,
          totalDeliveredCount: 0,
          codTodayAmount: 0,
          codTodayCount: 0,
          codUnsettledAmount: 0,
          codUnsettledCount: 0,
          codSettledAmount: 0,
          codSettledTodayAmount: 0,
        },
      };
    });

    res.json({
      canUseDeliveryStaff: Boolean(shop.canUseDeliveryStaff),
      deliveryEnabledByAdmin: Boolean(shop.deliveryEnabledByAdmin),
      deliveryActive: Boolean(shop.deliveryActive),
      riders,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Shop: Add a delivery boy (requires Admin permission canUseDeliveryStaff)
app.post("/shops/:shopId/riders", requireShop, async (req, res) => {
  try {
    if (req.params.shopId !== req.shop._id.toString()) {
      return res.status(403).json({ error: "Not your shop" });
    }
    if (!req.shop.canUseDeliveryStaff) {
      return res.status(403).json({ error: "Delivery Staff feature is not enabled for your shop yet. Please request Admin approval." });
    }

    const name = String(req.body?.name || '').trim();
    const phone = cleanIndianPhone(req.body?.phone || '');
    const pin = String(req.body?.pin || '').trim();
    const vehicle = String(req.body?.vehicle || 'Bike').trim().slice(0, 40) || 'Bike';

    if (name.length < 2) return res.status(400).json({ error: "Delivery boy name must be at least 2 characters." });
    if (!validatePhone(phone)) return res.status(400).json({ error: "Enter a valid 10-digit Indian mobile number." });
    if (!/^\d{4}$/.test(pin)) return res.status(400).json({ error: "PIN must be exactly 4 digits (e.g. 1234)." });

    const shop = await Shop.findById(req.params.shopId).select('deliveryPartners');
    if (!shop) return res.status(404).json({ error: "Shop not found" });

    if ((shop.deliveryPartners || []).some(p => p.phone === phone)) {
      return res.status(409).json({ error: "A delivery boy with this mobile number already exists in your shop." });
    }

    const pinHash = await bcrypt.hash(pin, 10);
    shop.deliveryPartners.push({ name, phone, pinHash, vehicle, isActive: true });
    await shop.save();

    const created = shop.deliveryPartners[shop.deliveryPartners.length - 1];
    notifyShopSSE(req.shop._id, 'refresh_orders');
    res.json({ success: true, rider: sanitizeRider(created) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Shop: Edit delivery boy name, phone, vehicle, active state, or reset 4-digit PIN
app.patch("/shops/:shopId/riders/:riderId", requireShop, async (req, res) => {
  try {
    if (req.params.shopId !== req.shop._id.toString()) {
      return res.status(403).json({ error: "Not your shop" });
    }
    if (!req.shop.canUseDeliveryStaff) {
      return res.status(403).json({ error: "Delivery Staff feature is not enabled for your shop by Admin." });
    }
    if (!mongoose.isValidObjectId(req.params.riderId)) {
      return res.status(400).json({ error: "Invalid rider id" });
    }

    const shop = await Shop.findById(req.params.shopId)
      .select(`${RIDER_SUBDOC_FIELDS} +deliveryPartners.pinHash +deliveryPartners.sessionTokens`);
    if (!shop) return res.status(404).json({ error: "Shop not found" });

    const rider = shop.deliveryPartners.id(req.params.riderId);
    if (!rider) return res.status(404).json({ error: "Delivery boy not found" });

    if (req.body?.name !== undefined) {
      const cleanName = String(req.body.name || '').trim();
      if (cleanName.length < 2) return res.status(400).json({ error: "Name must be at least 2 characters." });
      rider.name = cleanName;
    }
    if (req.body?.phone !== undefined) {
      const cleanPhone = cleanIndianPhone(req.body.phone);
      if (!validatePhone(cleanPhone)) return res.status(400).json({ error: "Enter a valid 10-digit Indian mobile number." });
      const duplicate = shop.deliveryPartners.some(
        p => p._id.toString() !== rider._id.toString() && p.phone === cleanPhone
      );
      if (duplicate) return res.status(409).json({ error: "Another delivery boy already uses this mobile number." });
      rider.phone = cleanPhone;
    }
    if (req.body?.vehicle !== undefined) {
      rider.vehicle = String(req.body.vehicle || 'Bike').trim().slice(0, 40) || 'Bike';
    }
    if (req.body?.isActive !== undefined) {
      rider.isActive = Boolean(req.body.isActive);
      if (!rider.isActive) rider.sessionTokens = [];
    }
    if (req.body?.pin !== undefined && String(req.body.pin).trim() !== '') {
      const cleanPin = String(req.body.pin).trim();
      if (!/^\d{4}$/.test(cleanPin)) return res.status(400).json({ error: "PIN must be exactly 4 digits." });
      rider.pinHash = await bcrypt.hash(cleanPin, 10);
      rider.sessionTokens = [];
    }

    await shop.save();

    // Keep active order snapshots in sync if name/phone was corrected.
    await Order.updateMany(
      { shopId: req.shop._id, assignedRiderId: rider._id, status: { $nin: ['Delivered ✅', 'Picked Up ✅', 'Cancelled ❌'] } },
      { $set: { assignedRiderName: rider.name, assignedRiderPhone: rider.phone } }
    );

    notifyRiderSSE(rider._id, 'refresh_orders');
    notifyShopSSE(req.shop._id, 'refresh_orders');
    res.json({ success: true, rider: sanitizeRider(rider) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Shop: Remove a delivery boy (blocked while active deliveries remain assigned)
app.delete("/shops/:shopId/riders/:riderId", requireShop, async (req, res) => {
  try {
    if (req.params.shopId !== req.shop._id.toString()) {
      return res.status(403).json({ error: "Not your shop" });
    }
    if (!req.shop.canUseDeliveryStaff) {
      return res.status(403).json({ error: "Delivery Staff feature is not enabled for your shop by Admin." });
    }
    if (!mongoose.isValidObjectId(req.params.riderId)) {
      return res.status(400).json({ error: "Invalid rider id" });
    }

    const activeAssigned = await Order.countDocuments({
      shopId: req.shop._id,
      assignedRiderId: req.params.riderId,
      fulfillmentType: 'DELIVERY',
      status: { $not: /✅|❌/ },
    });
    if (activeAssigned > 0) {
      return res.status(400).json({
        error: `This delivery boy still has ${activeAssigned} active delivery order(s). Reassign or complete them first, or pause the rider instead.`,
      });
    }

    await Shop.updateOne(
      { _id: req.params.shopId },
      { $pull: { deliveryPartners: { _id: new mongoose.Types.ObjectId(req.params.riderId) } } }
    );
    notifyShopSSE(req.shop._id, 'refresh_orders');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Shop: Mark unsettled COD cash collected by a rider as received by the shop
app.post("/shops/:shopId/riders/:riderId/settle-cod", requireShop, async (req, res) => {
  try {
    if (req.params.shopId !== req.shop._id.toString()) {
      return res.status(403).json({ error: "Not your shop" });
    }
    if (!req.shop.canUseDeliveryStaff) {
      return res.status(403).json({ error: "Delivery Staff feature is not enabled for your shop by Admin." });
    }
    if (!mongoose.isValidObjectId(req.params.riderId)) {
      return res.status(400).json({ error: "Invalid rider id" });
    }

    const filter = {
      shopId: req.shop._id,
      assignedRiderId: new mongoose.Types.ObjectId(req.params.riderId),
      fulfillmentType: 'DELIVERY',
      status: 'Delivered ✅',
      paymentMethod: 'POP',
      codSettledWithShop: { $ne: true },
    };
    if (Array.isArray(req.body?.orderIds) && req.body.orderIds.length > 0) {
      const validIds = req.body.orderIds.filter(id => mongoose.isValidObjectId(id)).map(id => new mongoose.Types.ObjectId(id));
      if (validIds.length === 0) return res.status(400).json({ error: "No valid orderIds supplied." });
      filter._id = { $in: validIds };
    }

    const ordersToSettle = await Order.find(filter).select('_id totalAmount').lean();
    if (ordersToSettle.length === 0) {
      return res.json({ success: true, settledCount: 0, settledAmount: 0 });
    }

    const settledAmount = ordersToSettle.reduce((sum, o) => sum + (Number(o.totalAmount) || 0), 0);
    await Order.updateMany(
      { _id: { $in: ordersToSettle.map(o => o._id) } },
      { $set: { codSettledWithShop: true, codSettledAt: new Date() } }
    );

    notifyRiderSSE(req.params.riderId, 'refresh_orders');
    notifyShopSSE(req.shop._id, 'refresh_orders');
    res.json({ success: true, settledCount: ordersToSettle.length, settledAmount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Shop: Assign or unassign a delivery boy on a delivery order
app.post("/orders/:id/assign-rider", requireShop, async (req, res) => {
  try {
    if (!req.shop.canUseDeliveryStaff) {
      return res.status(403).json({ error: "Delivery Staff feature is not enabled for your shop by Admin." });
    }
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid order id" });
    }
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found" });
    if (order.shopId.toString() !== req.shop._id.toString()) {
      return res.status(403).json({ error: "Not your order" });
    }
    if (order.fulfillmentType !== 'DELIVERY') {
      return res.status(400).json({ error: "Only Home Delivery orders can be assigned to a delivery boy." });
    }
    if (order.status?.includes('✅') || order.status?.includes('❌')) {
      return res.status(400).json({ error: "Cannot reassign a closed order." });
    }

    const prevRiderId = order.assignedRiderId ? String(order.assignedRiderId) : null;
    const reqRiderId = req.body?.riderId ? String(req.body.riderId).trim() : '';

    if (!reqRiderId) {
      order.assignedRiderId = null;
      order.assignedRiderName = '';
      order.assignedRiderPhone = '';
      order.assignedAt = null;
    } else {
      const rider = (req.shop.deliveryPartners || []).find(
        p => p._id.toString() === reqRiderId && p.isActive !== false
      );
      if (!rider) {
        return res.status(400).json({ error: "Selected delivery boy is paused or not found." });
      }
      order.assignedRiderId = rider._id;
      order.assignedRiderName = rider.name;
      order.assignedRiderPhone = rider.phone;
      order.assignedAt = new Date();
    }

    await order.save();
    notifyShopSSE(req.shop._id, 'refresh_orders');
    if (prevRiderId && prevRiderId !== String(order.assignedRiderId || '')) {
      notifyRiderSSE(prevRiderId, 'refresh_orders');
    }
    if (order.assignedRiderId) {
      notifyRiderSSE(order.assignedRiderId, 'refresh_orders');
    }
    res.json({ success: true, order });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Rider Auth: Login with 10-digit Phone + 4-digit PIN (+ optional shopId selector)
app.post("/rider-login", async (req, res) => {
  try {
    const cleanPhone = cleanIndianPhone(req.body?.phone || '');
    const cleanPin = String(req.body?.pin || '').trim();
    const shopId = req.body?.shopId ? String(req.body.shopId).trim() : '';

    if (!validatePhone(cleanPhone)) {
      return res.status(400).json({ error: "Please enter a valid 10-digit mobile number." });
    }
    if (!/^\d{4}$/.test(cleanPin)) {
      return res.status(400).json({ error: "Please enter your 4-digit PIN." });
    }

    const query = { "deliveryPartners.phone": cleanPhone };
    if (shopId) {
      if (!mongoose.Types.ObjectId.isValid(shopId)) {
        return res.status(400).json({ error: "Invalid shop selection." });
      }
      query._id = new mongoose.Types.ObjectId(shopId);
    }

    const candidateShops = await Shop.find(query)
      .select(`name phone fullAddress pincode location canUseDeliveryStaff deliveryEnabledByAdmin deliveryActive ${RIDER_SUBDOC_FIELDS} +deliveryPartners.pinHash`)
      .lean();

    const pinMatches = [];
    for (const s of candidateShops) {
      const partner = (s.deliveryPartners || []).find(p => p.phone === cleanPhone);
      if (!partner || !partner.pinHash) continue;
      const ok = await bcrypt.compare(cleanPin, partner.pinHash);
      if (ok) pinMatches.push({ shop: s, partner });
    }

    if (pinMatches.length === 0) {
      return res.status(401).json({ error: "Invalid mobile number or 4-digit PIN." });
    }

    const eligibleMatches = pinMatches.filter(m => m.shop.canUseDeliveryStaff && m.partner.isActive !== false);
    if (eligibleMatches.length === 0) {
      const first = pinMatches[0];
      if (!first.shop.canUseDeliveryStaff) {
        return res.status(403).json({ error: "Delivery Staff feature is not enabled for your shop by Admin yet." });
      }
      return res.status(403).json({ error: "Your delivery account is paused by the shopkeeper." });
    }

    if (eligibleMatches.length > 1 && !shopId) {
      return res.status(409).json({
        multipleShops: true,
        error: "Multiple shops found for this mobile number. Please select your shop.",
        shops: eligibleMatches.map(m => ({
          _id: m.shop._id,
          name: m.shop.name,
          fullAddress: m.shop.fullAddress,
          pincode: m.shop.pincode,
          riderName: m.partner.name,
        })),
      });
    }

    const chosen = eligibleMatches[0];
    const token = crypto.randomBytes(32).toString('hex');
    await Shop.updateOne(
      { _id: chosen.shop._id, "deliveryPartners._id": chosen.partner._id },
      {
        $push: {
          "deliveryPartners.$.sessionTokens": {
            $each: [{ token, createdAt: new Date() }],
            $slice: -10,
          },
        },
      }
    );

    res.json({
      token,
      rider: sanitizeRider(chosen.partner),
      shop: {
        _id: chosen.shop._id,
        name: chosen.shop.name,
        phone: chosen.shop.phone,
        fullAddress: chosen.shop.fullAddress,
        pincode: chosen.shop.pincode,
        location: chosen.shop.location,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Rider Auth: Logout current rider device session
app.post("/rider/logout", requireRider, async (req, res) => {
  try {
    const token = extractBearer(req);
    await Shop.updateOne(
      { _id: req.shop._id, "deliveryPartners._id": req.rider._id },
      { $pull: { "deliveryPartners.$.sessionTokens": { token } } }
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Rider: Fetch Active Deliveries + Past History + Today's COD Cash Summary
app.get("/rider/orders", requireRider, async (req, res) => {
  try {
    const range = String(req.query.range || 'today').toLowerCase();
    const allRiderOrders = await Order.find({
      shopId: req.shop._id,
      fulfillmentType: 'DELIVERY',
      assignedRiderId: req.rider._id,
    }).sort({ createdAt: -1 }).lean();

    const statsMap = computeRiderStatsMap(allRiderOrders);
    const summary = statsMap.get(String(req.rider._id)) || {
      activeCount: 0,
      deliveredTodayCount: 0,
      totalDeliveredCount: 0,
      codTodayAmount: 0,
      codTodayCount: 0,
      codUnsettledAmount: 0,
      codUnsettledCount: 0,
      codSettledAmount: 0,
      codSettledTodayAmount: 0,
    };

    const activeOrders = [];
    const completedAll = [];
    for (const o of allRiderOrders) {
      const s = String(o.status || '');
      if (!s.includes('✅') && !s.includes('❌')) {
        activeOrders.push(stripRiderSensitiveOrderFields(o));
      } else {
        completedAll.push(stripRiderSensitiveOrderFields(o));
      }
    }

    const { start: istStart, end: istEnd } = getIstDayBounds();
    const sevenDaysAgo = new Date(istStart.getTime() - 6 * 24 * 60 * 60 * 1000);
    const pastOrders = completedAll.filter(o => {
      if (range === 'all') return true;
      const dAt = getEffectiveDeliveryDate(o);
      if (range === '7d') return dAt >= sevenDaysAgo;
      return dAt >= istStart && dAt < istEnd;
    });

    res.json({
      rider: req.rider,
      shop: {
        _id: req.shop._id,
        name: req.shop.name,
        phone: req.shop.phone,
        fullAddress: req.shop.fullAddress,
        location: req.shop.location,
      },
      summary,
      activeOrders,
      pastOrders,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Rider: Start Delivery -> moves assigned order to Out for Delivery 🛵
app.post("/rider/orders/:id/start-delivery", requireRider, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid order id" });
    }
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found" });
    if (order.shopId.toString() !== req.shop._id.toString() || String(order.assignedRiderId || '') !== req.rider._id.toString()) {
      return res.status(403).json({ error: "This order is not assigned to you." });
    }
    if (order.fulfillmentType !== 'DELIVERY') {
      return res.status(400).json({ error: "Not a delivery order." });
    }
    if (order.status?.includes('✅') || order.status?.includes('❌')) {
      return res.status(400).json({ error: "Order is already closed." });
    }
    if (order.status === 'Out for Delivery 🛵') {
      return res.json({ success: true, order: stripRiderSensitiveOrderFields(order) });
    }
    const nextStatus = 'Out for Delivery 🛵';
    if (!isValidOrderTransition(order.status, nextStatus)) {
      return res.status(400).json({ error: `Wait for shop to accept order first (currently: ${order.status}).` });
    }

    order.statusHistory = [...(order.statusHistory || []), { status: nextStatus, at: new Date() }];
    order.status = nextStatus;
    await order.save();
    await notifyOrderStatusChange(order, nextStatus);
    res.json({ success: true, order: stripRiderSensitiveOrderFields(order) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Rider: Verify customer's 4-digit OTP at doorstep and complete delivery
app.post("/rider/orders/:id/verify-delivery-otp", requireRider, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid order id" });
    }
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found" });
    if (order.shopId.toString() !== req.shop._id.toString() || String(order.assignedRiderId || '') !== req.rider._id.toString()) {
      return res.status(403).json({ error: "This order is not assigned to you." });
    }
    const updated = await completeDeliveryOrderWithOtp(order, req.body?.otp);
    res.json({ success: true, order: stripRiderSensitiveOrderFields(updated) });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// Admin: Platform-wide Delivery Staff & Home Delivery Control Overview
app.get("/admin/delivery-overview", requireAdmin, async (req, res) => {
  try {
    const [shops, deliveryOrders] = await Promise.all([
      Shop.find()
        .select('name ownerName phone fullAddress pincode isOpen location deliveryEnabledByAdmin deliveryActive deliveryMinOrder deliveryFee deliveryMaxDistanceKm deliveryEstimatedMins canUseDeliveryStaff deliveryPartners')
        .sort({ name: 1 })
        .lean(),
      Order.find({ fulfillmentType: 'DELIVERY' })
        .sort({ createdAt: -1 })
        .limit(1000)
        .select('-deliveryOtp')
        .lean(),
    ]);

    const { start: istStart, end: istEnd } = getIstDayBounds();
    const riderStatsMap = computeRiderStatsMap(deliveryOrders);

    const shopStatsMap = new Map();
    const shopNameMap = new Map();
    for (const s of shops) {
      shopNameMap.set(String(s._id), { name: s.name, phone: s.phone });
      shopStatsMap.set(String(s._id), { activeDeliveries: 0, deliveredToday: 0, totalDeliveries: 0 });
    }

    let activeDeliveriesNow = 0;
    let deliveredToday = 0;
    let codCollectedToday = 0;
    let codUnsettledTotal = 0;

    for (const o of deliveryOrders) {
      const sid = String(o.shopId);
      const st = shopStatsMap.get(sid);
      const status = String(o.status || '');
      const amount = Number(o.totalAmount) || 0;

      if (!status.includes('✅') && !status.includes('❌')) {
        activeDeliveriesNow += 1;
        if (st) st.activeDeliveries += 1;
      } else if (status === 'Delivered ✅') {
        if (st) st.totalDeliveries += 1;
        const dAt = getEffectiveDeliveryDate(o);
        const isToday = dAt >= istStart && dAt < istEnd;
        if (isToday) {
          deliveredToday += 1;
          if (st) st.deliveredToday += 1;
        }
        if (o.paymentMethod === 'POP') {
          if (isToday) codCollectedToday += amount;
          if (!o.codSettledWithShop) codUnsettledTotal += amount;
        }
      }
    }

    let totalRiders = 0;
    let activeRiders = 0;
    const enrichedShops = shops.map(s => {
      const riders = (s.deliveryPartners || []).map(p => {
        totalRiders += 1;
        if (p.isActive !== false) activeRiders += 1;
        return {
          ...sanitizeRider(p),
          stats: riderStatsMap.get(String(p._id)) || {
            activeCount: 0,
            deliveredTodayCount: 0,
            totalDeliveredCount: 0,
            codTodayAmount: 0,
            codTodayCount: 0,
            codUnsettledAmount: 0,
            codUnsettledCount: 0,
            codSettledAmount: 0,
            codSettledTodayAmount: 0,
          },
        };
      });
      return {
        _id: s._id,
        name: s.name,
        ownerName: s.ownerName,
        phone: s.phone,
        fullAddress: s.fullAddress,
        pincode: s.pincode,
        isOpen: Boolean(s.isOpen),
        hasLocation: Boolean(s.location?.coordinates?.length === 2),
        deliveryEnabledByAdmin: Boolean(s.deliveryEnabledByAdmin),
        deliveryActive: Boolean(s.deliveryActive),
        deliveryMinOrder: Number(s.deliveryMinOrder) || 0,
        deliveryFee: Number(s.deliveryFee) || 0,
        deliveryMaxDistanceKm: Number(s.deliveryMaxDistanceKm) || 3,
        deliveryEstimatedMins: Number(s.deliveryEstimatedMins) || 30,
        canUseDeliveryStaff: Boolean(s.canUseDeliveryStaff),
        riders,
        deliveryStats: shopStatsMap.get(String(s._id)) || { activeDeliveries: 0, deliveredToday: 0, totalDeliveries: 0 },
      };
    });

    const recentOrders = deliveryOrders.slice(0, 80).map(o => {
      const shopInfo = shopNameMap.get(String(o.shopId)) || {};
      return {
        ...o,
        shopName: shopInfo.name || 'Shop',
        shopPhone: shopInfo.phone || '',
      };
    });

    res.json({
      kpis: {
        totalShopsWithDelivery: shops.filter(s => s.deliveryEnabledByAdmin).length,
        totalShopsWithStaff: shops.filter(s => s.canUseDeliveryStaff).length,
        totalRiders,
        activeRiders,
        activeDeliveriesNow,
        deliveredToday,
        codCollectedToday,
        codUnsettledTotal,
      },
      shops: enrichedShops,
      recentOrders,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 🔐 Shop confirms UPI payment receipt. The order was created with
// paymentStatus='PendingVerification' when the customer chose UPI at checkout;
// the shop opens OrdersTab, sees the order with a "Mark as paid" button, and
// hits this endpoint after checking their UPI app. Customer gets a push so
// they know the shop has acknowledged the payment.
//
// Bearer-token gated; the order must (a) belong to this shop, (b) be UPI, and
// (c) currently be PendingVerification. Idempotent — repeat hits return the
// already-paid order without re-firing notifications.
app.post("/orders/:id/mark-paid", requireShop, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid order id" });
    }
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found" });
    if (order.shopId.toString() !== req.shop._id.toString()) {
      return res.status(403).json({ error: "Not your order" });
    }
    if (order.status?.includes('✅') || order.status?.includes('❌')) {
      return res.status(400).json({ error: "Order is already closed." });
    }
    if (order.fulfillmentType !== 'DELIVERY' || !order.deliveryOtp) {
      return res.status(400).json({ error: "This order does not use delivery OTP handover." });
    }
    if (order.paymentMethod !== 'UPI') {
      return res.status(400).json({ error: "This order is not a UPI order." });
    }
    if (order.paymentStatus === 'Paid') {
      return res.json({ success: true, order, duplicate: true });
    }
    if (order.paymentStatus !== 'PendingVerification') {
      return res.status(400).json({ error: `Cannot mark paid — current status: ${order.paymentStatus}.` });
    }

    // Atomic flip so two devices on the shop's account can't both notify the
    // customer that "we received your UPI."
    const claim = await Order.updateOne(
      { _id: order._id, paymentStatus: 'PendingVerification' },
      { $set: { paymentStatus: 'Paid' } }
    );
    if (claim.modifiedCount !== 1) {
      const fresh = await Order.findById(order._id);
      return res.json({ success: true, order: fresh, duplicate: true });
    }
    order.paymentStatus = 'Paid';

    if (order.userId && mongoose.Types.ObjectId.isValid(order.userId)) {
      const shortId = order._id.toString().slice(-5).toUpperCase();
      const title = 'Payment Confirmed ✅';
      const message = `The shop confirmed your UPI payment for order #${shortId}.`;
      try {
        await Notification.create({ userId: order.userId, orderId: order._id, type: 'order', title, message });
        await sendPushNotification(order.userId, title, message);
      } catch (e) { console.error('mark-paid notify failed:', e.message); }
    }

    res.json({ success: true, order });
  } catch (err) {
    console.error("mark-paid error:", err);
    res.status(500).json({ error: err.message });
  }
});

// 🔐 Shop-initiated cancel with refund. Shares cancelOrderWithRefund() with
// the worker auto-cancel and admin force-cancel so the refund path is
// guaranteed identical across all three call sites.
app.post("/orders/:id/shop-cancel", requireShop, async (req, res) => {
  try {
    const order = await Order.findById(req.params.id)
      .populate('shopId', 'name phone')
      .populate('userId', 'name phone');
    if (!order) return res.status(404).json({ error: "Order not found" });

    const orderShopId = (order.shopId?._id || order.shopId).toString();
    if (orderShopId !== req.shop._id.toString()) {
      return res.status(403).json({ error: "Not your order" });
    }
    if (order.status?.includes('✅') || order.status?.includes('❌')) {
      return res.status(400).json({ error: "Order is already closed" });
    }

    const reason = (req.body && req.body.reason) || 'Cancelled by shop';
    const shortId = order._id.toString().slice(-5).toUpperCase();
    await cancelOrderWithRefund(order, {
      statusLabel: 'Cancelled ❌ (by shop)',
      customerTitle: 'Order Cancelled ❌',
      customerMsg: `Sorry — the shop cancelled your order #${shortId}. Refund is being processed.`,
      // Confirmation push to the shop too, so multi-device shops see the
      // cancellation reflected even on the device that didn't trigger it.
      shopTitle: 'Order Cancelled by You ❌',
      shopMsg: `Order #${shortId} has been cancelled. The customer was notified and the refund is being processed.`,
    });
    // Stamp the ops trail so admin / future audits see who cancelled and why.
    try {
      await Order.findByIdAndUpdate(order._id, {
        $push: { opsLog: { action: 'shop_cancel', adminName: req.shop.name || 'shop', text: reason, at: new Date() } }
      });
    } catch (e) { /* non-fatal */ }

    res.json({ success: true });
  } catch (err) {
    console.error("shop-cancel error:", err);
    res.status(500).json({ error: err.message });
  }
});

// 🔐 Customer-initiated cancel with refund. Only allowed while the order is
// still Pending — once the shop has accepted, the customer must contact the
// shop. Same refund path as every other cancel.
app.post("/orders/:id/user-cancel", requireUser, async (req, res) => {
  try {
    const order = await Order.findById(req.params.id)
      .populate('shopId', 'name phone')
      .populate('userId', 'name phone');
    if (!order) return res.status(404).json({ error: "Order not found" });

    const orderUserId = (order.userId?._id || order.userId).toString();
    if (orderUserId !== req.user._id.toString()) {
      return res.status(403).json({ error: "Not your order" });
    }
    if (order.status !== 'Pending') {
      return res.status(400).json({ error: `Order can no longer be cancelled — current status: ${order.status}. Please contact the shop.` });
    }

    const shortId = order._id.toString().slice(-5).toUpperCase();
    await cancelOrderWithRefund(order, {
      statusLabel: 'Cancelled ❌ (by customer)',
      // Confirmation push so the customer has a receipt in their notification
      // history and any other device they're logged in on reflects the cancel.
      customerTitle: 'Order Cancelled ❌',
      customerMsg: `Your order #${shortId} has been cancelled. Any coins or payment will be refunded shortly.`,
      shopTitle: 'Order Cancelled by Customer ❌',
      shopMsg: `The customer cancelled order #${shortId} before you accepted it.`,
    });
    try {
      await Order.findByIdAndUpdate(order._id, {
        $push: { opsLog: { action: 'user_cancel', adminName: req.user.name || 'customer', text: 'Customer cancelled while Pending', at: new Date() } }
      });
    } catch (e) { /* non-fatal */ }

    res.json({ success: true });
  } catch (err) {
    console.error("user-cancel error:", err);
    res.status(500).json({ error: err.message });
  }
});

// 📍 CUSTOMER COUNTER ARRIVAL NOTIFICATION — "I'm at the Shop"
// Customer taps to alert the shopkeeper they have arrived at the counter.
// Updates order.customerArrivedAt, triggers SSE 'customer_arrived' to the shop dashboard,
// and sends high-priority push notification so the shopkeeper is instantly alerted.
app.post("/orders/:id/customer-arrived", requireUser, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid order ID" });
    }
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found" });

    const orderUserId = (order.userId?._id || order.userId).toString();
    if (orderUserId !== req.user._id.toString()) {
      return res.status(403).json({ error: "Not your order" });
    }

    if (order.status?.includes('✅') || order.status?.includes('❌')) {
      return res.status(400).json({ error: "This order is already completed or cancelled." });
    }

    const now = new Date();
    order.customerArrivedAt = now;
    if (!order.statusHistory) order.statusHistory = [];
    if (!order.statusHistory.some(h => h.status === 'Customer Arrived 📍')) {
      order.statusHistory.push({ status: 'Customer Arrived 📍', at: now });
    }
    await order.save();

    const shortId = order._id.toString().slice(-5).toUpperCase();
    const customerName = req.user.name || "Customer";

    // 1. Live SSE update to shop dashboard (0ms latency)
    notifyShopSSE(String(order.shopId), 'customer_arrived');
    notifyShopSSE(String(order.shopId), 'refresh_orders');

    // 2. High-priority push notification to shopkeeper
    const shopTitle = `🚨 CUSTOMER AT COUNTER! (#${shortId})`;
    const shopMsg = `👤 ${customerName} has arrived to pick up Order #${shortId}. Token: #${shortId}`;
    try {
      await Notification.create({
        shopId: order.shopId,
        orderId: order._id,
        type: 'new_order',
        title: shopTitle,
        message: shopMsg
      });
      await sendPushNotification(order.shopId, shopTitle, shopMsg);
    } catch (e) {
      console.log('Customer arrival push notification skipped:', e.message);
    }

    res.json({ success: true, customerArrivedAt: order.customerArrivedAt, shortId });
  } catch (err) {
    console.error("customer-arrived error:", err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// 💬 IN-APP WHATSAPP-STYLE "SHOP CHAT & QUICK REPLACEMENT" ROUTES
// ============================================================================

// 1. Fetch chat history & active order summary (Dual-auth: user or shop)
app.get("/orders/:id/messages", requireOrderParty, async (req, res) => {
  try {
    const messages = await OrderMessage.find({ orderId: req.order._id })
      .sort({ createdAt: 1 })
      .limit(100)
      .lean();

    // Clear unread badge for the caller
    let needsSave = false;
    if (req.partyRole === 'user') {
      if (req.order.unreadCountUser > 0) {
        req.order.unreadCountUser = 0;
        needsSave = true;
      }
      await OrderMessage.updateMany(
        { orderId: req.order._id, readByUser: false },
        { $set: { readByUser: true } }
      );
    } else if (req.partyRole === 'shop') {
      if (req.order.unreadCountShop > 0) {
        req.order.unreadCountShop = 0;
        needsSave = true;
      }
      await OrderMessage.updateMany(
        { orderId: req.order._id, readByShop: false },
        { $set: { readByShop: true } }
      );
    }
    if (needsSave) {
      await Order.updateOne(
        { _id: req.order._id },
        { $set: { unreadCountUser: req.order.unreadCountUser, unreadCountShop: req.order.unreadCountShop } }
      );
    }

    // Sanitize any phantom proposal objects from prior bug
    const sanitizedMessages = messages.map(m => {
      if (m.proposal && (!m.proposal.proposalId || !m.proposal.replacementItem?.name)) {
        m.proposal = null;
      }
      return m;
    });

    res.json({
      success: true,
      messages: sanitizedMessages,
      order: {
        _id: req.order._id,
        status: req.order.status,
        items: req.order.items || [],
        totalAmount: req.order.totalAmount,
        paymentMethod: req.order.paymentMethod,
        paymentStatus: req.order.paymentStatus,
        adjustedDelta: req.order.adjustedDelta || 0,
        unreadCountUser: req.order.unreadCountUser || 0,
        unreadCountShop: req.order.unreadCountShop || 0,
        shopId: req.order.shopId,
        userId: req.order.userId,
      }
    });
  } catch (err) {
    console.error("GET /orders/:id/messages error:", err);
    res.status(500).json({ error: err.message });
  }
});

// 2. Send text message or photo (Dual-auth: user or shop)
app.post("/orders/:id/messages", requireOrderParty, async (req, res) => {
  try {
    const text = (req.body?.text || '').trim();
    const imageUrl = (req.body?.imageUrl || '').trim();

    if (!text && !imageUrl) {
      return res.status(400).json({ error: "Message text or image required" });
    }

    const isClosed = req.order.status?.includes('✅') || req.order.status?.includes('❌');
    if (isClosed) {
      return res.status(400).json({ error: "This order is closed. Chat is archived." });
    }

    const newMsg = await OrderMessage.create({
      orderId: req.order._id,
      senderRole: req.partyRole,
      senderName: req.partyName,
      text,
      imageUrl,
      proposal: null,
      readByUser: req.partyRole === 'user',
      readByShop: req.partyRole === 'shop',
      createdAt: new Date()
    });

    // Update unread count on order & send SSE notification
    const recipientUpdate = req.partyRole === 'user'
      ? { $inc: { unreadCountShop: 1 } }
      : { $inc: { unreadCountUser: 1 } };

    await Order.updateOne({ _id: req.order._id }, recipientUpdate);

    const targetShopId = (req.order.shopId?._id || req.order.shopId).toString();
    const targetUserId = (req.order.userId?._id || req.order.userId).toString();

    const shortId = req.order._id.toString().slice(-5).toUpperCase();
    if (req.partyRole === 'user') {
      notifyShopSSE(targetShopId, 'order_chat_update');
      notifyShopSSE(targetShopId, 'refresh_orders');
      try {
        await Notification.create({
          shopId: targetShopId,
          orderId: req.order._id,
          type: 'chat_message',
          title: `💬 Message from Customer (Order #${shortId})`,
          message: text || 'New message about order'
        });
        await sendPushNotification(targetShopId, `💬 Customer (Order #${shortId})`, text || 'New message');
      } catch (e) { console.error('Push notification to shop failed:', e.message); }
    } else {
      notifyUserSSE(targetUserId, 'order_chat_update');
      try {
        await Notification.create({
          userId: targetUserId,
          orderId: req.order._id,
          type: 'chat_message',
          title: `💬 Message from ${req.partyName || 'Shopkeeper'}`,
          message: text || `New message regarding Order #${shortId}`
        });
        await sendPushNotification(targetUserId, `💬 ${req.partyName || 'Shopkeeper'} (Order #${shortId})`, text || 'New message regarding your order');
      } catch (e) { console.error('Push notification to user failed:', e.message); }
    }

    res.json({ success: true, message: newMsg });
  } catch (err) {
    console.error("POST /orders/:id/messages error:", err);
    res.status(500).json({ error: err.message });
  }
});

// 3. Propose Item Replacement (Shopkeeper only)
app.post("/orders/:id/propose-replacement", requireOrderParty, async (req, res) => {
  try {
    if (req.partyRole !== 'shop') {
      return res.status(403).json({ error: "Only shopkeeper can propose replacements" });
    }

    const isClosed = req.order.status?.includes('✅') || req.order.status?.includes('❌');
    if (isClosed) {
      return res.status(400).json({ error: "Cannot propose replacement on a closed order." });
    }

    const { originalItemIndex, replacementItem } = req.body || {};
    const items = req.order.items || [];
    const orig = items[originalItemIndex];
    if (!orig) {
      return res.status(400).json({ error: "Original item not found in order." });
    }

    if (!replacementItem || !replacementItem.name || replacementItem.price === undefined) {
      return res.status(400).json({ error: "Replacement item details required" });
    }

    const origQty = Number(orig.qty) || 1;
    const origUnitPrice = Number(orig.sellingPrice || orig.price || orig.mrp || 0);
    const origTotal = origUnitPrice * origQty;

    const replQty = Number(replacementItem.qty) || origQty;
    const replUnitPrice = Number(replacementItem.price || replacementItem.sellingPrice || 0);
    const replTotal = replUnitPrice * replQty;
    const priceDelta = replTotal - origTotal;

    const proposalId = crypto.randomUUID ? crypto.randomUUID() : `prop_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    const proposalMessage = await OrderMessage.create({
      orderId: req.order._id,
      senderRole: 'shop',
      senderName: req.partyName,
      text: `⚠️ "${orig.name}" is out of stock. Suggested substitute: "${replacementItem.name}"`,
      proposal: {
        proposalId,
        type: 'replacement',
        originalItem: {
          productId: String(orig.productId || orig._id || ''),
          name: orig.name,
          qty: origQty,
          price: origUnitPrice,
          image: orig.image || '',
        },
        replacementItem: {
          productId: String(replacementItem.productId || replacementItem._id || ''),
          name: replacementItem.name,
          brand: replacementItem.brand || '',
          qty: replQty,
          price: replUnitPrice,
          image: replacementItem.image || '',
        },
        priceDelta,
        status: 'pending',
      },
      readByUser: false,
      readByShop: true,
      createdAt: new Date()
    });

    await Order.updateOne({ _id: req.order._id }, { $inc: { unreadCountUser: 1 } });

    const targetUserId = (req.order.userId?._id || req.order.userId).toString();
    notifyUserSSE(targetUserId, 'order_chat_update');

    const shortId = req.order._id.toString().slice(-5).toUpperCase();
    try {
      await Notification.create({
        userId: targetUserId,
        orderId: req.order._id,
        type: 'replacement_proposal',
        title: `🔄 Substitute Suggested (Order #${shortId})`,
        message: `Shopkeeper suggested "${replacementItem.name}" for "${orig.name}". Tap to review & accept.`
      });
      await sendPushNotification(
        targetUserId,
        `🔄 Item Replacement (Order #${shortId})`,
        `Shopkeeper suggested "${replacementItem.name}" for "${orig.name}". Tap to review & accept.`
      );
    } catch (e) { console.error('Push notification for proposal failed:', e.message); }

    res.json({ success: true, message: proposalMessage });
  } catch (err) {
    console.error("POST /orders/:id/propose-replacement error:", err);
    res.status(500).json({ error: err.message });
  }
});

// 4. Respond to Replacement or Add Item Proposal (Customer only)
app.post("/orders/:id/respond-proposal", requireOrderParty, async (req, res) => {
  try {
    if (req.partyRole !== 'user') {
      return res.status(403).json({ error: "Only customer can respond to proposals" });
    }

    const { messageId, decision, actionIfDeclined } = req.body || {};
    if (!messageId || !['accept', 'decline'].includes(decision)) {
      return res.status(400).json({ error: "messageId and decision ('accept' | 'decline') required" });
    }

    const msg = await OrderMessage.findById(messageId);
    if (!msg || msg.orderId.toString() !== req.order._id.toString()) {
      return res.status(404).json({ error: "Proposal message not found" });
    }

    if (!msg.proposal || msg.proposal.status !== 'pending') {
      return res.status(400).json({ error: `Proposal is already ${msg.proposal?.status || 'processed'}` });
    }

    const order = await Order.findById(req.order._id);
    let items = [...(order.items || [])];
    const isAddItem = msg.proposal.type === 'add_item';

    if (decision === 'accept') {
      if (isAddItem) {
        // Customer accepted adding the proposed item
        const item = msg.proposal.newItem || msg.proposal.replacementItem;
        const delta = Number(msg.proposal.priceDelta) || ((Number(item.price) || 0) * (Number(item.qty) || 1));
        items.push({
          productId: item.productId || undefined,
          name: item.name,
          brand: item.brand || '',
          price: Number(item.price) || 0,
          sellingPrice: Number(item.price) || 0,
          qty: Number(item.qty) || 1,
          image: item.image || '',
        });

        order.totalAmount = Math.max(0, Math.round(((order.totalAmount || 0) + delta) * 100) / 100);
        order.adjustedDelta = (order.adjustedDelta || 0) + delta;
        order.items = items;
        order.unreadCountShop = (order.unreadCountShop || 0) + 1;
        if (order.stockDeducted && item.productId) {
          try {
            const { deductedEntries } = await adjustShopStockForItems(order.shopId, [{ productId: item.productId, qty: Number(item.qty) || 1 }], -1);
            if (deductedEntries.length > 0) {
              order.stockDeductedItems = [...(order.stockDeductedItems || []), ...deductedEntries];
            }
          } catch (stockErr) {
            console.error('add_item stock deduct failed:', stockErr.message);
          }
        }
        await order.save();

        msg.proposal.status = 'accepted';
        msg.proposal.respondedAt = new Date();
        await msg.save();

        await OrderMessage.create({
          orderId: order._id,
          senderRole: 'system',
          senderName: 'System',
          text: `✅ Customer accepted addition: ${item.qty}x "${item.name}" (+₹${delta}). Order updated to ₹${order.totalAmount}.`,
          readByUser: true,
          readByShop: false,
          createdAt: new Date()
        });

      } else {
        // Replacement proposal accepted
        let targetIdx = items.findIndex(it =>
          it.name === msg.proposal.originalItem.name ||
          (it.productId && String(it.productId) === String(msg.proposal.originalItem.productId))
        );
        if (targetIdx === -1) targetIdx = 0;

        const origItemSnapshot = targetIdx >= 0 ? items[targetIdx] : msg.proposal.originalItem;
        const repl = msg.proposal.replacementItem;
        items[targetIdx] = {
          ...items[targetIdx],
          productId: repl.productId || items[targetIdx].productId,
          name: repl.name,
          brand: repl.brand || '',
          price: repl.price,
          sellingPrice: repl.price,
          qty: repl.qty || items[targetIdx].qty || 1,
          image: repl.image || items[targetIdx].image || '',
          substitutedFrom: msg.proposal.originalItem.name
        };

        const delta = Number(msg.proposal.priceDelta) || 0;
        order.totalAmount = Math.max(0, Math.round(((order.totalAmount || 0) + delta) * 100) / 100);
        order.adjustedDelta = (order.adjustedDelta || 0) + delta;
        order.items = items;
        order.unreadCountShop = (order.unreadCountShop || 0) + 1;
        if (order.stockDeducted) {
          try {
            const origPid = origItemSnapshot?.productId ? String(origItemSnapshot.productId) : '';
            const origQty = Number(origItemSnapshot?.qty) || 1;
            const tracked = (order.stockDeductedItems || []).find(e => String(e.productId) === origPid);
            if (tracked && tracked.qty > 0) {
              const restoreQty = Math.min(tracked.qty, origQty);
              await adjustShopStockForItems(order.shopId, [], +1, { exactEntries: [{ productId: origPid, qty: restoreQty }] });
              tracked.qty = Math.max(0, Math.round((tracked.qty - restoreQty) * 1000) / 1000);
              order.stockDeductedItems = (order.stockDeductedItems || []).filter(e => e.qty > 0);
            }
            if (repl.productId) {
              const { deductedEntries } = await adjustShopStockForItems(order.shopId, [{ productId: repl.productId, qty: repl.qty || origQty }], -1);
              if (deductedEntries.length > 0) {
                order.stockDeductedItems = [...(order.stockDeductedItems || []), ...deductedEntries];
              }
            }
          } catch (stockErr) {
            console.error('replacement stock swap failed:', stockErr.message);
          }
        }
        await order.save();

        msg.proposal.status = 'accepted';
        msg.proposal.respondedAt = new Date();
        await msg.save();

        // Post system announcement into chat
        await OrderMessage.create({
          orderId: order._id,
          senderRole: 'system',
          senderName: 'System',
          text: `✅ Customer accepted replacement: "${repl.name}" (${delta >= 0 ? '+' : ''}₹${delta}). Order updated to ₹${order.totalAmount}.`,
          readByUser: true,
          readByShop: false,
          createdAt: new Date()
        });
      }

    } else {
      // Customer declined
      if (isAddItem) {
        const item = msg.proposal.newItem || msg.proposal.replacementItem;
        msg.proposal.status = 'declined';
        msg.proposal.respondedAt = new Date();
        await msg.save();

        order.unreadCountShop = (order.unreadCountShop || 0) + 1;
        await order.save();

        await OrderMessage.create({
          orderId: order._id,
          senderRole: 'system',
          senderName: 'System',
          text: `❌ Customer declined extra item: "${item.name}". Order total remains ₹${order.totalAmount}.`,
          readByUser: true,
          readByShop: false,
          createdAt: new Date()
        });

      } else if (actionIfDeclined === 'remove') {
        const origName = msg.proposal.originalItem.name;
        const targetIdx = items.findIndex(it =>
          it.name === origName ||
          (it.productId && String(it.productId) === String(msg.proposal.originalItem.productId))
        );

        let deductAmount = (Number(msg.proposal.originalItem.price) || 0) * (Number(msg.proposal.originalItem.qty) || 1);
        const removedSnapshot = targetIdx !== -1 ? items[targetIdx] : msg.proposal.originalItem;
        if (targetIdx !== -1) {
          items.splice(targetIdx, 1);
        }

        order.totalAmount = Math.max(0, Math.round(((order.totalAmount || 0) - deductAmount) * 100) / 100);
        order.adjustedDelta = (order.adjustedDelta || 0) - deductAmount;
        order.items = items;
        order.unreadCountShop = (order.unreadCountShop || 0) + 1;
        if (order.stockDeducted && removedSnapshot?.productId) {
          try {
            const remPid = String(removedSnapshot.productId);
            const tracked = (order.stockDeductedItems || []).find(e => String(e.productId) === remPid);
            if (tracked && tracked.qty > 0) {
              const restoreQty = Math.min(tracked.qty, Number(removedSnapshot.qty) || 1);
              await adjustShopStockForItems(order.shopId, [], +1, { exactEntries: [{ productId: remPid, qty: restoreQty }] });
              tracked.qty = Math.max(0, Math.round((tracked.qty - restoreQty) * 1000) / 1000);
              order.stockDeductedItems = (order.stockDeductedItems || []).filter(e => e.qty > 0);
            }
          } catch (stockErr) {
            console.error('remove item stock restore failed:', stockErr.message);
          }
        }
        await order.save();

        msg.proposal.status = 'declined';
        msg.proposal.respondedAt = new Date();
        await msg.save();

        await OrderMessage.create({
          orderId: order._id,
          senderRole: 'system',
          senderName: 'System',
          text: `❌ Customer declined substitute. "${origName}" removed from order (-₹${deductAmount}). New total: ₹${order.totalAmount}.`,
          readByUser: true,
          readByShop: false,
          createdAt: new Date()
        });

      } else {
        msg.proposal.status = 'declined';
        msg.proposal.respondedAt = new Date();
        await msg.save();

        order.unreadCountShop = (order.unreadCountShop || 0) + 1;
        await order.save();

        await OrderMessage.create({
          orderId: order._id,
          senderRole: 'system',
          senderName: 'System',
          text: `💬 Customer declined substitute. Please keep original item if possible.`,
          readByUser: true,
          readByShop: false,
          createdAt: new Date()
        });
      }
    }

    const targetShopId = (order.shopId?._id || order.shopId).toString();
    const targetUserId = (order.userId?._id || order.userId).toString();
    notifyShopSSE(targetShopId, 'order_chat_update');
    notifyShopSSE(targetShopId, 'refresh_orders');
    notifyUserSSE(targetUserId, 'order_chat_update');

    const respShortId = order._id.toString().slice(-5).toUpperCase();
    try {
      const itemTitle = isAddItem ? 'Extra Item' : 'Substitute';
      const decisionTitle = decision === 'accept' ? `${itemTitle} Accepted ✅` : `${itemTitle} Declined ❌`;
      const decisionText = decision === 'accept'
        ? `Customer accepted. Order total updated to ₹${order.totalAmount}.`
        : `Customer declined ${itemTitle.toLowerCase()}.`;
      await Notification.create({
        shopId: targetShopId,
        orderId: order._id,
        type: 'proposal_response',
        title: `Order #${respShortId}: ${decisionTitle}`,
        message: decisionText
      });
      await sendPushNotification(targetShopId, `Order #${respShortId}: ${decisionTitle}`, decisionText);
    } catch (e) { console.error('Push notification for proposal response failed:', e.message); }

    res.json({ success: true, order, message: msg });
  } catch (err) {
    console.error("POST /orders/:id/respond-proposal error:", err);
    res.status(500).json({ error: err.message });
  }
});

// 5. Propose Adding Extra Item to Order (Shopkeeper only, requires user Accept/Reject)
app.post("/orders/:id/add-item", requireOrderParty, async (req, res) => {
  try {
    if (req.partyRole !== 'shop') {
      return res.status(403).json({ error: "Only shopkeeper can propose adding items" });
    }

    const isClosed = req.order.status?.includes('✅') || req.order.status?.includes('❌');
    if (isClosed) {
      return res.status(400).json({ error: "Cannot propose adding items to a closed order." });
    }

    const { name, price, qty, image, brand, productId } = req.body || {};
    if (!name || price === undefined) {
      return res.status(400).json({ error: "Item name and price required" });
    }

    const numQty = Math.max(1, Number(qty) || 1);
    const unitPrice = Math.max(0, Number(price) || 0);
    const addedCost = unitPrice * numQty;

    const proposalId = crypto.randomUUID ? crypto.randomUUID() : `prop_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    const proposalMessage = await OrderMessage.create({
      orderId: req.order._id,
      senderRole: 'shop',
      senderName: req.partyName,
      text: `➕ Shopkeeper proposed adding ${numQty}x "${name.trim()}" (+₹${addedCost}) to your order.`,
      proposal: {
        proposalId,
        type: 'add_item',
        newItem: {
          productId: String(productId || ''),
          name: name.trim(),
          brand: brand || '',
          qty: numQty,
          price: unitPrice,
          image: image || '',
        },
        replacementItem: {
          name: name.trim(),
          brand: brand || '',
          qty: numQty,
          price: unitPrice,
          image: image || '',
        },
        priceDelta: addedCost,
        status: 'pending',
      },
      readByUser: false,
      readByShop: true,
      createdAt: new Date()
    });

    await Order.updateOne({ _id: req.order._id }, { $inc: { unreadCountUser: 1 } });

    const targetUserId = (req.order.userId?._id || req.order.userId).toString();
    notifyUserSSE(targetUserId, 'order_chat_update');

    const addShortId = req.order._id.toString().slice(-5).toUpperCase();
    try {
      await Notification.create({
        userId: targetUserId,
        orderId: req.order._id,
        type: 'item_proposal',
        title: `➕ Extra Item Proposed (Order #${addShortId})`,
        message: `Shopkeeper wants to add ${numQty}x "${name.trim()}" (+₹${addedCost}). Tap to Accept or Reject.`
      });
      await sendPushNotification(
        targetUserId,
        `➕ Extra Item Proposed (Order #${addShortId})`,
        `Shopkeeper wants to add ${numQty}x "${name.trim()}" (+₹${addedCost}) to your order. Tap to Accept or Reject.`
      );
    } catch (e) { console.error('Push notification for add-item proposal failed:', e.message); }

    res.json({ success: true, message: proposalMessage, order: req.order });
  } catch (err) {
    console.error("POST /orders/:id/add-item error:", err);
    res.status(500).json({ error: err.message });
  }
});

// 6. 1-Tap Custom Parchi Note Pricing (Shopkeeper sets the counter price for a custom note item)
app.patch("/orders/:id/price-custom-item", requireOrderParty, async (req, res) => {
  try {
    if (req.partyRole !== 'shop') {
      return res.status(403).json({ error: "Only shopkeeper can set custom item prices" });
    }
    const isClosed = req.order.status?.includes('✅') || req.order.status?.includes('❌');
    if (isClosed) {
      return res.status(400).json({ error: "Cannot modify prices on a closed order." });
    }

    const idx = Number(req.body?.itemIndex);
    const unitPrice = Number(req.body?.price);
    const customName = req.body?.name !== undefined ? String(req.body.name).trim() : null;

    if (!Number.isInteger(idx) || idx < 0 || !Array.isArray(req.order.items) || idx >= req.order.items.length) {
      return res.status(400).json({ error: "Invalid itemIndex" });
    }
    if (!Number.isFinite(unitPrice) || unitPrice < 0 || unitPrice > 100000) {
      return res.status(400).json({ error: "Invalid price" });
    }

    const order = await Order.findById(req.order._id);
    if (!order) return res.status(404).json({ error: "Order not found" });

    const targetItem = order.items[idx];
    const qty = Math.max(1, Number(targetItem.qty) || 1);
    const oldLineTotal = (Number(targetItem.price) || 0) * qty;
    const newLineTotal = Number((unitPrice * qty).toFixed(2));
    const delta = Number((newLineTotal - oldLineTotal).toFixed(2));

    const updatedItem = {
      ...targetItem,
      price: unitPrice,
      qnty: targetItem.isCustomNote ? "Priced by shopkeeper" : (targetItem.qnty || ""),
      ...(customName ? { name: customName.slice(0, 300) } : {}),
    };

    order.items.set(idx, updatedItem);
    order.markModified('items');
    order.totalAmount = Math.max(0, Number(((Number(order.totalAmount) || 0) + delta).toFixed(2)));
    order.adjustedDelta = Number(((Number(order.adjustedDelta) || 0) + delta).toFixed(2));
    order.unreadCountUser = (Number(order.unreadCountUser) || 0) + 1;
    await order.save();

    const itemLabel = updatedItem.noteText || updatedItem.name || "Custom Item";
    const chatMsg = await OrderMessage.create({
      orderId: order._id,
      senderRole: 'shop',
      senderName: req.partyName,
      text: `📝 Shopkeeper priced "${itemLabel}" (${qty}x) at ₹${unitPrice} each (Line: ₹${newLineTotal} • Updated Order Total: ₹${order.totalAmount}).`,
      readByUser: false,
      readByShop: true,
      createdAt: new Date(),
    });

    const targetUserId = (req.order.userId?._id || req.order.userId || '').toString();
    if (targetUserId) {
      notifyUserSSE(targetUserId, 'order_chat_update');
      const shortId = order._id.toString().slice(-5).toUpperCase();
      try {
        await Notification.create({
          userId: targetUserId,
          orderId: order._id,
          type: 'order_update',
          title: `📝 Custom Item Priced (Order #${shortId})`,
          message: `Shopkeeper set "${itemLabel}" to ₹${newLineTotal}. Updated bill: ₹${order.totalAmount}.`,
        });
        await sendPushNotification(
          targetUserId,
          `📝 Custom Item Priced (Order #${shortId})`,
          `Shopkeeper set "${itemLabel}" to ₹${newLineTotal}. Updated bill: ₹${order.totalAmount}.`
        );
      } catch (e) { console.error("Custom item price notification error:", e.message); }
    }
    notifyShopSSE(String(order.shopId?._id || order.shopId), 'refresh_orders');

    res.json({ success: true, order, message: chatMsg });
  } catch (err) {
    console.error("PATCH /orders/:id/price-custom-item error:", err);
    res.status(500).json({ error: err.message });
  }
});


// --- 🌟 REVIEW ROUTES ---
// requireUser + ownership check. Old behaviour let anyone forge reviews for
// any order, mark anyone's order isReviewed, and sink any shop's rating to 1
// by spamming the endpoint. userId is now taken from the session, not the body.
app.post("/reviews/order-review", requireUser, async (req, res) => {
  try {
    const { orderId, shop, items } = req.body || {};
    if (!orderId || !mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ error: "Valid orderId required" });
    }

    const order = await Order.findById(orderId);
    if (!order) return res.status(404).json({ error: "Order not found" });
    if (order.userId.toString() !== req.user._id.toString()) {
      return res.status(403).json({ error: "Not your order" });
    }
    if (order.isReviewed) return res.status(409).json({ error: "Order already reviewed" });

    const userId = req.user._id;
    const userName = req.user.name || 'Customer';
    const reviewsToInsert = [];

    // Resolve the target shopId once, falling back to the order's own shopId
    // when the client forgot to send it. Used to silently drop the rating if
    // shop.shopId was missing, so older orders' reviews never counted toward
    // the shop's average.
    const resolvedShopId = (shop && shop.shopId && mongoose.Types.ObjectId.isValid(shop.shopId))
      ? shop.shopId
      : (order.shopId ? order.shopId.toString() : null);

    if (shop && shop.rating > 0 && resolvedShopId) {
      reviewsToInsert.push({ userId, userName, orderId, targetId: resolvedShopId, targetType: 'shop', rating: Math.max(1, Math.min(5, Number(shop.rating))), comment: String(shop.reviewText || '').slice(0, 1000) });
    }

    if (Array.isArray(items)) {
      items.forEach(item => {
        if (item.rating > 0 && item.productId && mongoose.Types.ObjectId.isValid(item.productId)) {
          reviewsToInsert.push({ userId, userName, orderId, targetId: item.productId, targetType: 'product', rating: Math.max(1, Math.min(5, Number(item.rating))), comment: '' });
        }
      });
    }

    if (reviewsToInsert.length > 0) {
      await Review.insertMany(reviewsToInsert);
    }

    if (shop && shop.rating > 0 && resolvedShopId) {
      await recomputeShopRating(resolvedShopId);
    }

    await Order.findByIdAndUpdate(orderId, { $set: { isReviewed: true } });
    res.status(200).json({ message: 'Reviews submitted successfully!' });

  } catch (error) {
    console.error("Review submission error:", error);
    res.status(500).json({ error: 'Failed to submit reviews' });
  }
});

app.get("/reviews/shop/:shopId", async (req, res) => {
  try {
    const reviews = await Review.find({ targetId: req.params.shopId, targetType: 'shop' }).sort({ createdAt: -1 }).limit(10);
    res.json(reviews);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get("/reviews/product/:productId", async (req, res) => {
  try {
    const reviews = await Review.find({ targetId: req.params.productId, targetType: 'product' }).sort({ createdAt: -1 }).limit(15);
    res.json(reviews);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get("/reviews/order/:orderId", async (req, res) => {
  try {
    const { orderId } = req.params;
    let query = { orderId: orderId };
    if (mongoose.Types.ObjectId.isValid(orderId)) {
      query = { $or: [{ orderId: orderId }, { orderId: new mongoose.Types.ObjectId(orderId) }] };
    }
    const reviews = await Review.find(query);
    res.json(reviews);
  } catch (err) {
    console.error("Fetch Order Reviews Error:", err);
    res.status(500).json({ error: "Failed to load order reviews" });
  }
});

// Recompute and persist the aggregate rating + total review count for a shop.
// Used after PATCH/DELETE so the shop's headline rating stays accurate.
async function recomputeShopRating(shopId) {
  if (!shopId || !mongoose.isValidObjectId(shopId)) return;
  const [agg] = await Review.aggregate([
    { $match: { targetId: new mongoose.Types.ObjectId(shopId), targetType: 'shop' } },
    { $group: { _id: null, avg: { $avg: '$rating' }, count: { $sum: 1 } } },
  ]);
  await Shop.findByIdAndUpdate(shopId, {
    rating: agg ? Number(agg.avg.toFixed(1)) : 5.0,
    totalReviews: agg ? agg.count : 0,
  });
}

// PATCH /reviews/:id — owner-only edit of rating + comment.
app.patch("/reviews/:id", requireUser, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "Invalid review id" });
    const review = await Review.findById(req.params.id);
    if (!review) return res.status(404).json({ error: "Review not found" });
    if (review.userId.toString() !== req.user._id.toString()) {
      return res.status(403).json({ error: "Not your review" });
    }
    const next = {};
    if (req.body?.rating !== undefined) {
      const r = Math.max(1, Math.min(5, Number(req.body.rating)));
      if (!Number.isFinite(r)) return res.status(400).json({ error: "Rating must be 1–5." });
      next.rating = r;
    }
    if (typeof req.body?.comment === 'string') {
      next.comment = req.body.comment.slice(0, 1000);
    }
    if (Object.keys(next).length === 0) return res.status(400).json({ error: "Nothing to update." });
    Object.assign(review, next);
    await review.save();

    if (review.targetType === 'shop' && 'rating' in next) {
      await recomputeShopRating(review.targetId);
    }
    res.json(review);
  } catch (err) {
    console.error('review update error:', err);
    res.status(500).json({ error: err.message });
  }
});

// DELETE /reviews/:id — owner-only. If the order had only one review and it's
// deleted, the order is allowed to be reviewed again (isReviewed=false), so a
// user who deleted a wrong review can submit a fresh one.
app.delete("/reviews/:id", requireUser, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: "Invalid review id" });
    const review = await Review.findById(req.params.id);
    if (!review) return res.status(404).json({ error: "Review not found" });
    if (review.userId.toString() !== req.user._id.toString()) {
      return res.status(403).json({ error: "Not your review" });
    }
    const { targetType, targetId, orderId } = review;
    await Review.deleteOne({ _id: review._id });

    if (targetType === 'shop') await recomputeShopRating(targetId);

    // If no reviews remain on this order, let the user re-submit one.
    const remaining = await Review.countDocuments({ orderId });
    if (remaining === 0 && orderId) {
      await Order.updateOne({ _id: orderId }, { $set: { isReviewed: false } });
    }
    res.json({ success: true });
  } catch (err) {
    console.error('review delete error:', err);
    res.status(500).json({ error: err.message });
  }
});

// --- 📣 COMPLAINT ROUTES ---
// Customer files a complaint. Notifies the admin in-app, and pings the shop
// when the complaint is targeted at one. Bearer-token gated — userId / userName
// / userPhone come from the session so the caller can't impersonate someone.
// Rate-limited: 5 complaints per 10 min/IP to stop spam against a shop.
app.post("/complaints", rateLimit('complaints', 5, 10 * 60 * 1000), requireUser, async (req, res) => {
  try {
    const { targetType, message } = req.body || {};
    if (!targetType || !message || !message.trim()) {
      return res.status(400).json({ error: "targetType and message are required." });
    }

    const shopId = req.body.shopId && mongoose.isValidObjectId(req.body.shopId) ? req.body.shopId : null;
    const complaint = new Complaint({
      userId: req.user._id,
      userName: req.user.name || 'Customer',
      userPhone: req.user.phone || '',
      targetType,
      shopId,
      itemName: (req.body.itemName || '').toString().slice(0, 200),
      message: message.trim().slice(0, 2000),
    });
    await complaint.save();

    // Notify the shop if this complaint targets them.
    if (complaint.shopId && (targetType === 'shop' || targetType === 'item')) {
      const title = "📣 New Complaint";
      const body = `${complaint.userName} filed a complaint${complaint.itemName ? ` about "${complaint.itemName}"` : ''}.`;
      try {
        await Notification.create({ shopId: complaint.shopId, type: 'system', title, message: body });
        await sendPushNotification(complaint.shopId, title, body);
      } catch (e) { console.log("Shop complaint notify skipped:", e.message); }
    }

    res.status(201).json(complaint);
  } catch (err) {
    console.error("Complaint create error:", err);
    res.status(500).json({ error: err.message });
  }
});

// Admin — all complaints, newest first, with shop populated for display.
app.get("/complaints", requireAdmin, async (req, res) => {
  try {
    const list = await Complaint.find()
      .populate('shopId', 'name phone')
      .sort({ createdAt: -1 })
      .limit(500);
    res.json(list);
  } catch (err) { res.status(500).json({ error: "Failed to fetch complaints" }); }
});

// Shop view — only complaints filed against this shop. Bearer-token gated.
app.get("/complaints/shop/:shopId", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const list = await Complaint.find({ shopId: req.params.shopId })
      .sort({ createdAt: -1 });
    res.json(list);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// User view — every complaint a given customer filed, newest first. Used by
// the "My Complaints" screen so the user can read replies. Bearer-token gated.
app.get("/complaints/user/:userId", requireUser, async (req, res) => {
  try {
    if (req.user._id.toString() !== req.params.userId) {
      return res.status(403).json({ error: "Not your complaints" });
    }
    const list = await Complaint.find({ userId: req.params.userId })
      .populate('shopId', 'name')
      .sort({ createdAt: -1 });
    res.json(list);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Either the admin OR the targeted shop can change status. Used to be unauth'd
// (anyone could mark complaints resolved to bury them).
const requireShopOrAdmin2 = async (req, res, next) => {
  const adminToken = req.headers['x-admin-token'];
  if (adminToken && process.env.ADMIN_TOKEN && adminToken === process.env.ADMIN_TOKEN) {
    req.isAdmin = true;
    return next();
  }
  return requireShop(req, res, next);
};

// Status updates: open ↔ reviewed ↔ resolved.
app.patch("/complaints/:id", requireShopOrAdmin2, async (req, res) => {
  try {
    const { status } = req.body || {};
    if (!['open', 'reviewed', 'resolved'].includes(status)) {
      return res.status(400).json({ error: "Invalid status." });
    }
    const complaint = await Complaint.findById(req.params.id);
    if (!complaint) return res.status(404).json({ error: "Complaint not found." });
    // Shop can only mutate complaints filed against itself.
    if (!req.isAdmin) {
      const complaintShopId = complaint.shopId ? complaint.shopId.toString() : '';
      if (complaintShopId !== req.shop._id.toString()) {
        return res.status(403).json({ error: "Not your complaint" });
      }
    }
    complaint.status = status;
    await complaint.save();
    res.json(complaint);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Shop or admin posts a reply onto a complaint. The original customer is
// notified in-app + via OneSignal so they know to come back and read it.
// Bearer-token / admin-token gated; authorType is derived from the credential,
// not the body, so a logged-in shop can't pose as "admin" or vice versa.
app.post("/complaints/:id/replies", requireShopOrAdmin2, async (req, res) => {
  try {
    const { message } = req.body || {};
    if (!message || !message.trim()) {
      return res.status(400).json({ error: "Reply message is required." });
    }

    const complaint = await Complaint.findById(req.params.id);
    if (!complaint) return res.status(404).json({ error: "Complaint not found." });

    let authorType, authorName;
    if (req.isAdmin) {
      authorType = 'admin';
      authorName = (req.body.authorName || 'Zeepzy Support').toString().slice(0, 120);
    } else {
      // Shop reply — must own the complaint.
      const complaintShopId = complaint.shopId ? complaint.shopId.toString() : '';
      if (complaintShopId !== req.shop._id.toString()) {
        return res.status(403).json({ error: "Not your complaint" });
      }
      authorType = 'shop';
      authorName = (req.shop.name || 'Shop').toString().slice(0, 120);
    }

    complaint.replies.push({
      authorType,
      authorName,
      message: message.trim().slice(0, 2000),
    });
    // A fresh reply implies someone is engaging with it — auto-bump 'open' to
    // 'reviewed' so the admin queue reflects reality.
    if (complaint.status === 'open') complaint.status = 'reviewed';
    await complaint.save();

    // Notify the customer who filed it.
    if (complaint.userId) {
      const who = authorType === 'shop' ? 'The shop' : 'Zeepzy support';
      const title = "📣 Reply to your complaint";
      const body = `${who} replied: ${message.trim().slice(0, 120)}`;
      try {
        await Notification.create({ userId: complaint.userId, type: 'system', title, message: body });
        await sendPushNotification(complaint.userId, title, body);
      } catch (e) { console.log("Reply notify skipped:", e.message); }
    }

    res.status(201).json(complaint);
  } catch (err) {
    console.error("Reply create error:", err);
    res.status(500).json({ error: err.message });
  }
});

// --- AUTH / OTP ROUTES ---
app.post("/auth/send-otp", async (req, res) => {
  try {
    const phone = String(req.body.phone || "").trim();
    const incomingPurpose = String(req.body.purpose || 'register');
    const purpose = (incomingPurpose === 'login' || incomingPurpose === 'reset') ? incomingPurpose : 'register';

    if (!validatePhone(phone)) {
      return res.status(400).json({ error: "Enter a valid 10-digit Indian mobile number." });
    }
    if (!checkOtpRateLimit(phone)) {
      return res.status(429).json({ error: "Too many OTP requests. Try again in 15 minutes." });
    }

    // Registration: phone must NOT already exist. Reset: phone MUST already
    // exist (otherwise someone could probe whether a number is registered).
    if (purpose === 'register') {
      const existing = await User.findOne({ phone }).select('_id').lean();
      if (existing) return res.status(409).json({ error: "Phone already registered. Please log in." });
    } else if (purpose === 'reset') {
      const existing = await User.findOne({ phone }).select('_id').lean();
      if (!existing) return res.status(404).json({ error: "No account found with that number." });
    }

    const otp = String(Math.floor(100000 + Math.random() * 900000));
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 min

    // Wipe any prior unverified OTPs for the same phone+purpose so verify-otp finds only the latest.
    await OtpRequest.deleteMany({ phone, purpose, verified: false });
    await OtpRequest.create({ phone, otp, purpose, expiresAt });

    const sendResult = await sendOtpSms(phone, otp);

    const payload = { success: true, expiresInSeconds: 600 };
    // Dev mode convenience: surface the OTP in the response so testing is painless.
    // This branch is gated on SMS_PROVIDER_CONFIGURED so production can never leak it.
    if (!SMS_PROVIDER_CONFIGURED) payload.devOtp = otp;
    res.json(payload);
  } catch (err) {
    console.error("send-otp error:", err);
    res.status(500).json({ error: "Could not send OTP." });
  }
});

app.post("/auth/verify-otp", async (req, res) => {
  try {
    const phone = String(req.body.phone || "").trim();
    const otp = String(req.body.otp || "").trim();
    const incomingPurpose = String(req.body.purpose || 'register');
    const purpose = (incomingPurpose === 'login' || incomingPurpose === 'reset') ? incomingPurpose : 'register';

    if (!validatePhone(phone)) return res.status(400).json({ error: "Invalid phone number." });
    if (!/^\d{6}$/.test(otp)) return res.status(400).json({ error: "Enter the 6-digit OTP." });

    const record = await OtpRequest.findOne({ phone, purpose, consumed: false }).sort({ createdAt: -1 });
    if (!record) return res.status(400).json({ error: "No OTP found. Please request a new one." });
    if (record.expiresAt < new Date()) return res.status(400).json({ error: "OTP expired. Please request a new one." });
    if (record.attempts >= 5) return res.status(429).json({ error: "Too many wrong attempts. Request a new OTP." });

    if (record.otp !== otp) {
      record.attempts += 1;
      await record.save();
      return res.status(400).json({ error: `Wrong OTP. ${5 - record.attempts} attempt(s) left.` });
    }

    record.verified = true;
    await record.save();

    // The token is the OtpRequest._id — short-lived, single-use, tied to a verified phone.
    res.json({ success: true, verificationToken: record._id.toString() });
  } catch (err) {
    console.error("verify-otp error:", err);
    res.status(500).json({ error: "Could not verify OTP." });
  }
});

// Reset password using a verified OTP token. Mirrors /register's token check:
// only a verified, unconsumed 'reset' OtpRequest tied to the same phone is
// accepted, and the token is burned on success so it can't reset twice.
app.post("/auth/reset-password", async (req, res) => {
  try {
    const { phone, newPassword, verificationToken } = req.body || {};
    const phoneStr = String(phone || "").trim();

    if (!validatePhone(phoneStr)) return res.status(400).json({ error: "Enter a valid 10-digit Indian mobile number." });
    if (!validatePassword(newPassword)) return res.status(400).json({ error: "Password must be at least 6 characters." });
    if (!verificationToken) return res.status(400).json({ error: "Please verify your phone number first." });
    if (!mongoose.Types.ObjectId.isValid(verificationToken)) {
      return res.status(400).json({ error: "Invalid verification token." });
    }

    const otpRecord = await OtpRequest.findById(verificationToken);
    if (!otpRecord || otpRecord.phone !== phoneStr || otpRecord.purpose !== 'reset' || !otpRecord.verified || otpRecord.consumed || otpRecord.expiresAt < new Date()) {
      return res.status(400).json({ error: "Phone verification expired or invalid. Please request a new OTP." });
    }

    // select:+password so we can write the new hash to the doc and save.
    const user = await User.findOne({ phone: phoneStr }).select('+password').populate('primaryShop');
    if (!user) return res.status(404).json({ error: "No account found with that number." });

    user.password = await bcrypt.hash(newPassword, 10);
    await user.save();

    otpRecord.consumed = true;
    await otpRecord.save();

    // Auto-login on reset — same shape as /login and /register so the frontend
    // can drop straight into the app.
    const sessionToken = await issueSessionToken(User, user._id);
    const safe = user.toObject();
    delete safe.password;
    delete safe.sessionTokens;
    res.json({ ...safe, sessionToken });
  } catch (err) {
    console.error("reset-password error:", err);
    res.status(500).json({ error: "Could not reset password. Please try again." });
  }
});

// --- USER ROUTES ---
app.post("/register", async (req, res) => {
  try {
    const { name, phone, password, pincode, referredBy, verificationToken } = req.body;

    if (!validatePhone(phone)) return res.status(400).json({ error: "Enter a valid 10-digit Indian mobile number." });
    if (!validatePincode(pincode)) return res.status(400).json({ error: "Pincode must be exactly 6 digits." });
    if (!validatePassword(password)) return res.status(400).json({ error: "Password must be at least 6 characters." });
    if (!name || !name.trim()) return res.status(400).json({ error: "Please enter your name." });
    if (!verificationToken) return res.status(400).json({ error: "Please verify your phone number first." });

    // Verify the OTP token: must be a verified, unconsumed OtpRequest for the SAME phone.
    if (!mongoose.Types.ObjectId.isValid(verificationToken)) {
      return res.status(400).json({ error: "Invalid verification token." });
    }
    const otpRecord = await OtpRequest.findById(verificationToken);
    if (!otpRecord || otpRecord.phone !== String(phone).trim() || otpRecord.purpose !== 'register' || !otpRecord.verified || otpRecord.consumed || otpRecord.expiresAt < new Date()) {
      return res.status(400).json({ error: "Phone verification expired or invalid. Please request a new OTP." });
    }

    const existing = await User.findOne({ phone }).select('_id').lean();
    if (existing) return res.status(409).json({ error: "Phone already registered. Please log in." });

    const baseName = name.substring(0, 4).toUpperCase().replace(/\s/g, '') || "PACK";
    const refCode = baseName + Math.floor(1000 + Math.random() * 9000);
    let startingCoins = 0;
    if (referredBy) {
      const coinConfig = await getCoinConfig();
      const refBonus = coinConfig.enabled ? (coinConfig.referralBonusCoins || 0) : 0;
      if (refBonus > 0) {
        // Atomic $inc instead of read-modify-write — two concurrent registrations
        // with the same code used to award the referrer only once across both.
        const result = await User.updateOne(
          { referralCode: referredBy },
          { $inc: { coins: refBonus } }
        );
        if (result.matchedCount === 1) startingCoins = refBonus;
      }
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const u = new User({
      name: name.trim(),
      phone: String(phone).trim(),
      pincode: String(pincode).trim(),
      password: passwordHash,
      referredBy,
      referralCode: refCode,
      coins: startingCoins,
    });
    await u.save();

    // Burn the OTP so the same token cannot register a second account.
    otpRecord.consumed = true;
    await otpRecord.save();

    // Auto-login: new user gets a session token so they don't need to log in again.
    const sessionToken = await issueSessionToken(User, u._id);

    const safe = u.toObject();
    delete safe.password;
    delete safe.sessionTokens;
    res.json({ ...safe, sessionToken });
  } catch (err) {
    console.error("register error:", err);
    res.status(500).json({ error: "Registration failed. Please try again." });
  }
});

app.post("/login", async (req, res) => {
  try {
    const phone = String(req.body.phone || "").trim();
    const password = String(req.body.password || "");
    if (!validatePhone(phone)) return res.status(400).json({ error: "Enter a valid 10-digit Indian mobile number." });
    if (!password) return res.status(400).json({ error: "Enter your password." });

    // password is schema-level select:false (so it doesn't leak via GET /users)
    // — must opt in explicitly here or bcrypt.compare sees undefined and every
    // login fails as "Invalid phone or password" even for correct credentials.
    const user = await User.findOne({ phone }).select('+password').populate('primaryShop');
    if (!user) return res.status(400).json({ error: "Invalid phone or password." });

    let matches = false;
    if (looksHashed(user.password)) {
      matches = await bcrypt.compare(password, user.password);
    } else {
      // Legacy plaintext path: check equality, then silently upgrade to bcrypt on success.
      matches = user.password === password;
      if (matches) {
        user.password = await bcrypt.hash(password, 10);
        await user.save();
      }
    }

    if (!matches) return res.status(400).json({ error: "Invalid phone or password." });

    // Session token for protected endpoints (order cancel, etc).
    const sessionToken = await issueSessionToken(User, user._id);

    const safe = user.toObject();
    delete safe.password;
    delete safe.sessionTokens;
    res.json({ ...safe, sessionToken });
  } catch (err) {
    console.error("login error:", err);
    res.status(500).json({ error: "Login failed. Please try again." });
  }
});

// ==========================================
// 🔥 OAUTH LOGIN — single entry point for Google + email/password (Firebase)
// ==========================================
// Frontend calls this with a Firebase ID token from one of:
//   - signInWithPopup(googleProvider)           → sign_in_provider="google.com"
//   - signInWithEmailAndPassword                → sign_in_provider="password"
//   - createUserWithEmailAndPassword (verified) → sign_in_provider="password"
// We verify the token, find-or-create a User row keyed by firebaseUid (with
// email as a secondary lookup so a user who later changes their email still
// resolves to the same account), and issue a session token.
app.post("/auth/oauth-login", async (req, res) => {
  try {
    const decoded = await verifyFirebaseIdToken(req.body?.idToken);

    const provider = decoded.firebase?.sign_in_provider || "unknown";
    const email = decoded.email ? String(decoded.email).toLowerCase().trim() : null;
    const emailVerified = !!decoded.email_verified;
    const displayName = decoded.name || (email ? email.split("@")[0] : "User");
    const uid = decoded.uid;

    // Reject unverified email/password — they shouldn't be able to log in
    // until they click the verification link.
    if (provider === "password" && !emailVerified) {
      return res.status(403).json({ error: "Please verify your email first. Check your inbox for the link." });
    }
    if (!email && provider !== "phone") {
      return res.status(400).json({ error: "No email associated with this sign-in method." });
    }

    // Find by firebaseUid first (the canonical key). Fall back to email so an
    // existing email/password account auto-resolves when the same user later
    // signs in with Google — Firebase considers them the same identity under
    // "one account per email", so they share a uid; but if email-enumeration
    // protection caused Firebase to issue a separate uid, the email match
    // catches it and we merge by setting firebaseUid below.
    let user = await User.findOne({ firebaseUid: uid });
    if (!user && email) user = await User.findOne({ email });

    if (!user) {
      // New signup. Build a referral code from the display name (matches the
      // pattern /register uses for legacy users).
      const baseName = (displayName || "USER").substring(0, 4).toUpperCase().replace(/\s/g, '') || "PACK";
      const refCode = baseName + Math.floor(1000 + Math.random() * 9000);
      user = new User({
        name: displayName,
        email,
        firebaseUid: uid,
        authProviders: [provider],
        referralCode: refCode,
      });
      await user.save();
    } else {
      // Returning user — backfill any missing identity fields and the new
      // provider. updateOne so we don't trip validators on legacy docs.
      const toSet = {};
      if (!user.firebaseUid) toSet.firebaseUid = uid;
      if (!user.email && email) toSet.email = email;
      const providers = new Set(user.authProviders || []);
      providers.add(provider);
      const newProviders = [...providers];
      if (newProviders.length !== (user.authProviders || []).length) toSet.authProviders = newProviders;
      if (Object.keys(toSet).length) {
        await User.updateOne({ _id: user._id }, { $set: toSet });
        Object.assign(user, toSet);
      }
    }

    // Populate primaryShop the same way /login does so the frontend renders
    // the shop badge correctly on first paint.
    await user.populate('primaryShop');

    const sessionToken = await issueSessionToken(User, user._id);
    const safe = user.toObject();
    delete safe.password;
    delete safe.sessionTokens;
    res.json({ ...safe, sessionToken });
  } catch (err) {
    const status = err.statusCode || 500;
    if (status === 500) console.error("oauth-login error:", err);
    res.status(status).json({ error: err.message || "OAuth login failed." });
  }
});

// ==========================================
// 🔁 ADD EMAIL — legacy phone+password user attaches an email
// ==========================================
// Flow (frontend):
//   1. User signs in with phone OTP via Firebase → gets a phone-provider Firebase user
//   2. linkWithCredential(EmailAuthProvider.credential(email, pw)) → attaches email
//   3. sendEmailVerification
//   4. POST here with the freshly-issued idToken + the original phone, so we can
//      attach the firebaseUid + email to the existing User row.
// Verification can wait — the link itself proves ownership of both phone (OTP)
// and (after the user clicks the email link) email. We just record the link.
app.post("/auth/add-email", async (req, res) => {
  try {
    const decoded = await verifyFirebaseIdToken(req.body?.idToken);
    const phoneFromBody = String(req.body?.phone || "").trim();
    const phoneFromToken = decoded.phone_number ? String(decoded.phone_number).replace(/^\+91/, '') : null;
    const email = decoded.email ? String(decoded.email).toLowerCase().trim() : null;

    if (!email) return res.status(400).json({ error: "Token has no email. Did the link step run?" });
    if (!phoneFromBody && !phoneFromToken) return res.status(400).json({ error: "No phone to attach this email to." });

    // Trust the phone embedded in the Firebase token over the request body.
    const phone = phoneFromToken || phoneFromBody;

    const user = await User.findOne({ phone });
    if (!user) return res.status(404).json({ error: "No account found for that phone." });

    // Guard against attaching an email already used by another account.
    const emailOwner = await User.findOne({ email });
    if (emailOwner && String(emailOwner._id) !== String(user._id)) {
      return res.status(409).json({ error: "This email is already linked to a different account." });
    }

    const providers = new Set(user.authProviders || []);
    providers.add("password");
    providers.add("phone");
    await User.updateOne({ _id: user._id }, {
      $set: {
        email,
        firebaseUid: decoded.uid,
        authProviders: [...providers],
      },
    });

    res.json({ ok: true });
  } catch (err) {
    const status = err.statusCode || 500;
    if (status === 500) console.error("add-email error:", err);
    res.status(status).json({ error: err.message || "Could not link email." });
  }
});

// ==========================================
// 📞 ADD PHONE — email/Google user adds phone at checkout
// ==========================================
// No OTP — bearer-token session is the only auth. The phone is recorded
// unverified; we still gate on Indian-mobile shape and reject collisions
// with another account so two users can't share a number.
app.post("/users/:id/phone", requireUser, async (req, res) => {
  try {
    if (String(req.user._id) !== String(req.params.id)) {
      return res.status(403).json({ error: "Cannot set phone for another user." });
    }
    const raw = String(req.body?.phone || "").trim();
    const phone = cleanIndianPhone(raw);
    if (!validatePhone(phone)) {
      return res.status(400).json({ error: "Enter a valid 10-digit Indian mobile number." });
    }

    const owner = await User.findOne({ phone });
    let mergedCoins = 0;
    let mergedPrimaryShop = null;
    if (owner && String(owner._id) !== String(req.user._id)) {
      // If the phone belongs to a walk-in Counter POS profile that hasn't linked
      // an email/Google account yet, seamlessly merge their POS orders, loyalty
      // coins, and primaryShop into this authenticated account!
      const isPosWalkinStub = !owner.firebaseUid && !owner.email && !owner.password;
      if (!isPosWalkinStub) {
        return res.status(409).json({ error: "This phone is already linked to a different account." });
      }
      mergedCoins = Number(owner.coins) || 0;
      mergedPrimaryShop = owner.primaryShop || null;
      await Order.updateMany({ userId: owner._id }, { $set: { userId: req.user._id } });
      await KhataAccount.updateMany({ userId: owner._id }, { $set: { userId: req.user._id } });
      await KhataTransaction.updateMany({ userId: owner._id }, { $set: { userId: req.user._id } });
      await User.deleteOne({ _id: owner._id });
    }
    // Also attach any Khata ledger rows recorded against this phone before signup
    await KhataAccount.updateMany({ customerPhone: phone, userId: null }, { $set: { userId: req.user._id } });
    await KhataTransaction.updateMany({ customerPhone: phone, userId: null }, { $set: { userId: req.user._id } });

    const providers = new Set(req.user.authProviders || []);
    providers.add("phone-unverified");
    const updateDoc = {
      $set: {
        phone,
        authProviders: [...providers],
        ...((!req.user.primaryShop && mergedPrimaryShop) ? { primaryShop: mergedPrimaryShop } : {}),
      },
      ...(mergedCoins > 0 ? { $inc: { coins: mergedCoins } } : {}),
    };
    const updated = await User.findByIdAndUpdate(
      req.user._id,
      updateDoc,
      { new: true },
    ).populate('primaryShop');

    res.json(updated);
  } catch (err) {
    const status = err.statusCode || 500;
    if (status === 500) console.error("add-phone error:", err);
    res.status(status).json({ error: err.message || "Could not save phone." });
  }
});

// Admin-only directory, capped at 500 rows. password/sessionTokens are
// schema-level select:false so they never leak.
app.get("/users", requireAdmin, async (req, res) => {
  try {
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 200));
    const users = await User.find().sort({ createdAt: -1 }).limit(limit);
    res.json(users);
  } catch (err) { res.status(500).json({ error: "Failed to fetch users" }); }
});
// Bearer-token gated — :id must match the session. Previously unauth'd,
// which let any visitor read another user's phone, pincode, address, coin
// balance, and primaryShop. Admin path goes through /admin/users/:id/profile.
app.get("/users/:id", requireUser, async (req, res) => {
  try {
    if (req.user._id.toString() !== req.params.id) {
      return res.status(403).json({ error: "Not your profile" });
    }
    res.json(await User.findById(req.params.id).populate('primaryShop'));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
// Field whitelist — anything not in this list is dropped before the update.
// Closes the mass-assignment hole where a client could PATCH /users/:id with
// { coins: 999999 } or push a forged sessionTokens entry to hijack the account.
const USER_WRITABLE = ['name', 'pincode', 'address', 'primaryShop', 'savedBaskets'];
app.patch("/users/:id", requireUser, async (req, res) => {
  try {
    if (req.user._id.toString() !== req.params.id) {
      return res.status(403).json({ error: "Cannot modify another user's profile" });
    }
    const updateData = pickFields(req.body || {}, USER_WRITABLE);
    if (updateData.primaryShop === "") updateData.primaryShop = null;
    if (updateData.pincode && !validatePincode(updateData.pincode)) {
      return res.status(400).json({ error: "Pincode must be exactly 6 digits." });
    }
    res.json(await User.findByIdAndUpdate(req.params.id, updateData, { new: true }).populate('primaryShop'));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ==========================================
// ==========================================
// 🛒 SHARED BASKETS
// ==========================================
app.post("/shared-baskets", requireUser, async (req, res) => {
  try {
    const { name, emoji, items } = req.body;
    if (!name || !items || !items.length) return res.status(400).json({ error: "Name and items are required" });
    const shared = await SharedBasket.create({
      userId: req.user._id,
      name,
      emoji: emoji || '🧺',
      items
    });
    res.json({ id: shared._id });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get("/shared-baskets/:id", async (req, res) => {
  try {
    const shared = await SharedBasket.findById(req.params.id);
    if (!shared) return res.status(404).json({ error: "Basket not found or expired" });
    res.json(shared);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ==========================================
// 📍 USER ADDRESS BOOK ROUTES
// ==========================================
// Multi-address CRUD. Each user has User.addresses[] — Home, Work, etc.
// At most one is isDefault:true; the helper below clears the previous default
// on each set-default so the constraint can't drift. All routes are bearer-
// token gated and confined to the requesting user's own document.
const ADDRESS_WRITABLE = ['label', 'line1', 'line2', 'landmark', 'pincode', 'phone', 'latitude', 'longitude', 'accuracy'];
const sanitizeAddressBody = (src = {}) => {
  const out = {};
  for (const k of ['label', 'line1', 'line2', 'landmark', 'pincode']) {
    if (src[k] !== undefined) out[k] = String(src[k] || '').slice(0, 200);
  }
  if (src.phone !== undefined) {
    out.phone = String(src.phone || '').replace(/\D/g, '').slice(-10);
  }
  if (src.latitude !== undefined && src.latitude !== null && !isNaN(Number(src.latitude))) {
    out.latitude = Number(src.latitude);
  }
  if (src.longitude !== undefined && src.longitude !== null && !isNaN(Number(src.longitude))) {
    out.longitude = Number(src.longitude);
  }
  if (src.accuracy !== undefined && src.accuracy !== null && !isNaN(Number(src.accuracy))) {
    out.accuracy = Number(src.accuracy);
  }
  return out;
};

app.get("/users/:id/addresses", requireUser, async (req, res) => {
  try {
    if (req.user._id.toString() !== req.params.id) {
      return res.status(403).json({ error: "Not your addresses" });
    }
    const u = await User.findById(req.params.id).select('addresses').lean();
    res.json(u?.addresses || []);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post("/users/:id/addresses", requireUser, async (req, res) => {
  try {
    if (req.user._id.toString() !== req.params.id) {
      return res.status(403).json({ error: "Not your addresses" });
    }
    const body = sanitizeAddressBody(req.body);
    if (!body.line1 || !body.line1.trim()) {
      return res.status(400).json({ error: "Address line 1 is required." });
    }
    if (body.pincode && !validatePincode(body.pincode)) {
      return res.status(400).json({ error: "Pincode must be exactly 6 digits." });
    }
    const wantDefault = !!req.body?.isDefault;
    const user = await User.findById(req.params.id).select('addresses');
    if (!user) return res.status(404).json({ error: "User not found" });
    // If the user has no addresses yet, the first one is the default regardless.
    const isFirst = (user.addresses || []).length === 0;
    const isDefault = wantDefault || isFirst;
    if (isDefault) {
      // Clear any previous default before pushing the new one.
      user.addresses.forEach(a => { a.isDefault = false; });
    }
    user.addresses.push({ ...body, isDefault });
    await user.save();
    res.status(201).json(user.addresses);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.patch("/users/:id/addresses/:addrId", requireUser, async (req, res) => {
  try {
    if (req.user._id.toString() !== req.params.id) {
      return res.status(403).json({ error: "Not your addresses" });
    }
    const user = await User.findById(req.params.id).select('addresses');
    if (!user) return res.status(404).json({ error: "User not found" });
    const addr = user.addresses.id(req.params.addrId);
    if (!addr) return res.status(404).json({ error: "Address not found" });

    const body = sanitizeAddressBody(req.body);
    if (body.pincode && !validatePincode(body.pincode)) {
      return res.status(400).json({ error: "Pincode must be exactly 6 digits." });
    }
    Object.assign(addr, body);
    if (req.body?.isDefault === true) {
      user.addresses.forEach(a => { a.isDefault = a._id.toString() === addr._id.toString(); });
    }
    await user.save();
    res.json(user.addresses);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete("/users/:id/addresses/:addrId", requireUser, async (req, res) => {
  try {
    if (req.user._id.toString() !== req.params.id) {
      return res.status(403).json({ error: "Not your addresses" });
    }
    const user = await User.findById(req.params.id).select('addresses');
    if (!user) return res.status(404).json({ error: "User not found" });
    const addr = user.addresses.id(req.params.addrId);
    if (!addr) return res.status(404).json({ error: "Address not found" });
    const wasDefault = !!addr.isDefault;
    addr.deleteOne();
    // If we removed the default, promote whichever address is now first so the
    // user always has exactly one default (when they have any addresses).
    if (wasDefault && user.addresses.length > 0) {
      user.addresses[0].isDefault = true;
    }
    await user.save();
    res.json(user.addresses);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// --- SHOP ROUTES ---
// 🛡️ Admin-only firehose with every field except password/sessionTokens.
// Used by the admin Shops tab. Previously this was public and dumped phone,
// fssai, gst, panNumber and upiId for every shop on the platform to any
// unauthenticated visitor — a PII / financial-id leak.
app.get("/shops", requireAdmin, async (req, res) => {
  try {
    res.json(await Shop.find().sort({ name: 1 }).limit(500));
  } catch (err) { res.status(500).json({ error: "Failed to fetch shops" }); }
});
// Public, slim variant for the customer storefront. Returns ONLY the fields a
// customer screen actually needs: name, image, hours, rating, pincode, open
// status. No phone / fssai / gst / pan / upiId leakage. The Nearby page and
// any other unauthenticated discovery view should use this.
app.get("/shops/public", async (req, res) => {
  try {
    const shops = await Shop.find({}, {
      name: 1, shopImage: 1, operatingHours: 1, fullAddress: 1, pincode: 1,
      serviceablePincodes: 1, isOpen: 1, acceptsPreOrders: 1, isAcceptingOrders: 1,
      rating: 1, totalReviews: 1, totalOrdersFulfilled: 1, location: 1,
    }).sort({ name: 1 }).limit(500);
    res.json(shops);
  } catch (err) { res.status(500).json({ error: "Failed to fetch shops" }); }
});
// Admin-only shop creation. Previously unauth'd — anyone could create a shop
// with any phone (provided it didn't collide) and a known password. Password
// is bcrypt-hashed before save (validatePassword enforces ≥6 chars).
app.post("/shops", requireAdmin, async (req, res) => {
  try {
    const body = { ...(req.body || {}) };
    const pw = body.password;
    if (!validatePassword(pw)) {
      return res.status(400).json({ error: "Password must be at least 6 characters." });
    }
    body.password = await bcrypt.hash(String(pw), 10);
    const newShop = new Shop(body);
    await newShop.save();
    const safe = newShop.toObject();
    delete safe.password;
    delete safe.sessionTokens;
    res.json(safe);
  } catch (err) {
    if (err && err.code === 11000) return res.status(409).json({ error: "A shop with that phone already exists." });
    res.status(500).json({ error: "Failed to create shop" });
  }
});
// Shop login with bcrypt + lazy migration. Legacy plaintext rows still in the
// DB are detected via looksHashed(); on a successful plaintext match we
// re-hash and persist before issuing the token, so within one login per shop
// the entire collection migrates to bcrypt without admin intervention.
app.post("/shop-login", async (req, res) => {
  try {
    const phone = String(req.body?.phone || '').trim();
    const password = String(req.body?.password || '');
    // password is select:false, so must opt in explicitly to compare.
    // ⚡ PERFORMANCE: Exclude heavy inventory & combos from login payload
    // so login responds in ~100ms instead of transferring megabytes of JSON!
    const shop = await Shop.findOne({ phone }).select('+password -inventory -combos');
    if (!shop) return res.status(401).json({ error: "Invalid" });

    let ok = false;
    if (looksHashed(shop.password)) {
      ok = await bcrypt.compare(password, shop.password);
    } else {
      ok = shop.password === password;
      // Lazy upgrade: hash + persist so the next login goes through bcrypt.
      if (ok) {
        try {
          const newHash = await bcrypt.hash(password, 10);
          await Shop.updateOne({ _id: shop._id }, { $set: { password: newHash } });
        } catch (e) { console.error('shop password rehash failed:', e.message); }
      }
    }
    if (!ok) return res.status(401).json({ error: "Invalid" });

    // Issue a fresh session token — front-end stores it and sends in
    // Authorization: Bearer for every order-mutating request.
    const sessionToken = await issueSessionToken(Shop, shop._id);

    const safe = shop.toObject();
    delete safe.password;
    delete safe.sessionTokens;
    res.json({ ...safe, sessionToken });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
app.get("/shops/all/:pincode", async (req, res) => {
  try {
    const pin = String(req.params.pincode || '').trim();
    const shops = await Shop.find(
      { $or: [{ pincode: pin }, { serviceablePincodes: pin }] },
      'name shopImage operatingHours fullAddress pincode serviceablePincodes isOpen acceptsPreOrders isAcceptingOrders rating totalReviews totalOrdersFulfilled location deliveryEnabledByAdmin deliveryActive deliveryMinOrder deliveryFee deliveryMaxDistanceKm deliveryEstimatedMins'
    ).lean();

    // Optional ?lat=&lng= from the customer. When present we attach a
    // distanceKm field and sort closest-first; shops without a stored
    // location fall to the bottom unchanged.
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    const hasCustomerLoc = Number.isFinite(lat) && Number.isFinite(lng)
      && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

    if (hasCustomerLoc) {
      for (const s of shops) {
        const coords = s.location && Array.isArray(s.location.coordinates) ? s.location.coordinates : null;
        if (coords && coords.length === 2 && Number.isFinite(coords[0]) && Number.isFinite(coords[1])) {
          s.distanceKm = Number(haversineKm(lng, lat, coords[0], coords[1]).toFixed(2));
        }
      }
      shops.sort((a, b) => {
        const da = typeof a.distanceKm === 'number' ? a.distanceKm : Infinity;
        const db = typeof b.distanceKm === 'number' ? b.distanceKm : Infinity;
        return da - db;
      });
    }

    res.json(shops);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Shop sets / updates its pickup location. Bearer-token gated — only the shop
// itself (logged in on some device) can move its own pin.
app.patch("/shops/:id/location", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.id) {
      return res.status(403).json({ error: "Cannot modify another shop's location" });
    }
    const lat = Number(req.body.lat);
    const lng = Number(req.body.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return res.status(400).json({ error: "Invalid lat/lng" });
    }
    const updated = await Shop.findByIdAndUpdate(
      req.params.id,
      { location: { type: 'Point', coordinates: [lng, lat] } },
      { new: true }
    );
    invalidateShopLeanMenuCache(req.params.id);
    res.json(await getSlimShop(req.params.id) || updated);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Reverse-geocode GPS coordinates to a readable local address via OpenStreetMap Nominatim.
// Cached per ~11m grid cell for 24h to respect Nominatim's rate-limit policy.
const reverseGeocodeCache = new Map();
const REVERSE_GEOCODE_TTL_MS = 24 * 60 * 60 * 1000;

const parseNominatimAddress = (data) => {
  const addr = data?.address || {};
  const dedupe = (parts) => {
    const seen = new Set();
    const out = [];
    for (const raw of parts) {
      const val = String(raw || '').trim();
      if (!val) continue;
      const key = val.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(val);
      }
    }
    return out;
  };

  const street = [addr.house_number, addr.road || addr.pedestrian || addr.residential].filter(Boolean).join(' ');
  const locality = addr.neighbourhood || addr.suburb || addr.quarter || addr.hamlet || '';
  const city = addr.city || addr.town || addr.village || addr.county || addr.state_district || '';
  const state = addr.state || '';
  const rawPin = String(addr.postcode || '').replace(/\s+/g, '');
  const pincode = /^\d{6}$/.test(rawPin) ? rawPin : '';

  const line1Parts = dedupe([street, locality, city]);
  const line2Parts = dedupe([locality, city, state]);
  const fallbackName = String(data?.display_name || '').split(',').slice(0, 3).map(s => s.trim()).filter(Boolean).join(', ');

  return {
    line1: line1Parts.join(', ') || fallbackName,
    line2: line2Parts.join(', '),
    pincode,
  };
};

app.get("/geocode/reverse", async (req, res) => {
  try {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return res.status(400).json({ error: "Invalid lat/lng" });
    }

    const cacheKey = `${lat.toFixed(4)},${lng.toFixed(4)}`;
    const cached = reverseGeocodeCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return res.json(cached.data);
    }

    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&addressdetails=1&accept-language=en`;
    const upstream = await fetch(url, {
      headers: { "User-Agent": "Zeepzy/1.0 (https://zeepzy.in)" },
      signal: AbortSignal.timeout(5000),
    });
    if (!upstream.ok) {
      return res.status(502).json({ error: "Reverse geocoding service unavailable" });
    }

    const json = await upstream.json();
    const parsed = parseNominatimAddress(json);
    if (reverseGeocodeCache.size >= 500) {
      reverseGeocodeCache.clear();
    }
    reverseGeocodeCache.set(cacheKey, { data: parsed, expiresAt: Date.now() + REVERSE_GEOCODE_TTL_MS });
    res.json(parsed);
  } catch (err) {
    res.status(502).json({ error: "Reverse geocoding failed" });
  }
});

const searchGeocodeCache = new Map();
const SEARCH_GEOCODE_TTL_MS = 6 * 60 * 60 * 1000;

app.get("/geocode/search", async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json([]);

    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    const hasBias = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
    const cacheKey = `${q.toLowerCase()}|${hasBias ? `${lat.toFixed(2)},${lng.toFixed(2)}` : 'in'}`;
    const cached = searchGeocodeCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return res.json(cached.data);
    }

    const photonUrl = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=6&lang=en&bbox=68.1,6.5,97.4,37.1${hasBias ? `&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}` : ''}`;
    const nominatimUrl = `https://nominatim.openstreetmap.org/search?format=jsonv2&q=${encodeURIComponent(q)}&countrycodes=in&addressdetails=1&limit=6&accept-language=en`;

    const [photonRes, nomRes] = await Promise.allSettled([
      fetch(photonUrl, { headers: { "User-Agent": "Zeepzy/1.0 (https://zeepzy.in)" }, signal: AbortSignal.timeout(4500) })
        .then(r => (r.ok ? r.json() : null)),
      fetch(nominatimUrl, { headers: { "User-Agent": "Zeepzy/1.0 (https://zeepzy.in)" }, signal: AbortSignal.timeout(4500) })
        .then(r => (r.ok ? r.json() : null)),
    ]);

    const results = [];
    const seen = new Set();
    const pushItem = (item) => {
      if (!Number.isFinite(item.latitude) || !Number.isFinite(item.longitude) || !item.label) return;
      const key = `${item.latitude.toFixed(3)},${item.longitude.toFixed(3)}`;
      if (seen.has(key)) return;
      seen.add(key);
      results.push(item);
    };

    if (photonRes.status === 'fulfilled' && Array.isArray(photonRes.value?.features)) {
      for (const f of photonRes.value.features) {
        const coords = f?.geometry?.coordinates;
        if (!Array.isArray(coords) || coords.length < 2) continue;
        const p = f.properties || {};
        const title = p.name || p.street || p.locality || p.district || p.city || '';
        const subtitle = [p.street !== title ? p.street : '', p.locality || p.suburb, p.city || p.county, p.state, p.postcode]
          .filter(Boolean)
          .filter((v, i, arr) => arr.indexOf(v) === i)
          .join(', ');
        const label = [title, subtitle].filter(Boolean).join(' · ') || subtitle;
        pushItem({
          name: title || subtitle,
          subtitle,
          label,
          latitude: Number(coords[1]),
          longitude: Number(coords[0]),
          pincode: /^\d{6}$/.test(String(p.postcode || '')) ? String(p.postcode) : '',
        });
      }
    }

    if (nomRes.status === 'fulfilled' && Array.isArray(nomRes.value)) {
      for (const n of nomRes.value) {
        const addr = n.address || {};
        const parts = String(n.display_name || '').split(',').map(s => s.trim()).filter(Boolean);
        const title = parts[0] || '';
        const subtitle = parts.slice(1, 4).join(', ');
        const rawPin = String(addr.postcode || '').replace(/\s+/g, '');
        pushItem({
          name: title,
          subtitle,
          label: parts.slice(0, 4).join(', '),
          latitude: Number(n.lat),
          longitude: Number(n.lon),
          pincode: /^\d{6}$/.test(rawPin) ? rawPin : '',
        });
      }
    }

    const finalResults = results.slice(0, 8);
    if (searchGeocodeCache.size >= 500) searchGeocodeCache.clear();
    searchGeocodeCache.set(cacheKey, { data: finalResults, expiresAt: Date.now() + SEARCH_GEOCODE_TTL_MS });
    res.json(finalResults);
  } catch {
    res.json([]);
  }
});

const getPopulatedShop = (shopId) => {
  invalidateShopLeanMenuCache(shopId);
  return Shop.findById(shopId)
    .populate({ path: 'inventory.product', select: SHOP_PRODUCT_POPULATE_SELECT })
    .populate({ path: 'combos.productIds', select: SHOP_PRODUCT_POPULATE_SELECT })
    .lean();
};

// ⚡ FIX #2 — Slim shop helper: returns shop WITHOUT populated inventory.
// Used by toggle / profile-patch responses so they don't re-join 500+ products
// just to confirm that one boolean was saved.
const getSlimShop = (shopId) => {
  invalidateShopLeanMenuCache(shopId);
  return Shop.findById(shopId)
    .select('-sessionTokens -password')
    .lean();
};

// ⚡ FIX #2 — Slim inventory helper: populates ONLY inventory (no combos).
// Used by inventory add/update/delete responses so the caller gets a fresh
// populated list without the extra combos join.
const INVENTORY_POPULATE_SELECT = 'name brand category subCategory extraCategories extraSubCategories mrp qnty emoji image isVeg itemGroupId barcode searchTags';
const getPopulatedInventory = (shopId) => {
  invalidateShopLeanMenuCache(shopId);
  return Shop.findById(shopId)
    .select('inventory inventoryMode combos')
    .populate({ path: 'inventory.product', select: INVENTORY_POPULATE_SELECT })
    .populate({ path: 'combos.productIds', select: INVENTORY_POPULATE_SELECT })
    .lean();
};

app.get("/shops/:id/menu", async (req, res) => {
  try {
    const sid = String(req.params.id || '');
    if (!sid) return res.status(400).json({ error: "Invalid shop id" });

    // 🔐 If authenticated as that exact shop owner, return full document (minus password & sessionTokens)
    const token = extractBearer(req) || (typeof req.query.token === 'string' ? req.query.token : '');
    if (token) {
      const isOwner = await Shop.findOne({ _id: sid, "sessionTokens.token": token }).select('_id').lean();
      if (isOwner) {
        res.set("Cache-Control", "private, no-cache");
        const fullShop = await Shop.findById(sid)
          .select('-password -sessionTokens')
          .populate('inventory.product', 'name brand category subCategory mrp qnty emoji image isVeg itemGroupId barcode searchTags')
          .populate('combos.productIds', 'name mrp image qnty')
          .lean();
        return res.json(fullShop);
      }
    }

    res.set("Cache-Control", "public, max-age=60, stale-while-revalidate=120");
    const cached = shopFullMenuCache.get(sid);
    if (cached && cached.data && Date.now() < cached.expiresAt) {
      return res.json(cached.data);
    }
    if (cached && cached.inFlight) {
      return res.json(await cached.inFlight);
    }

    const PUBLIC_MENU_PROJECTION = 'name shopImage pincode serviceablePincodes fullAddress operatingHours isOpen acceptsPreOrders isAcceptingOrders rating totalReviews totalOrdersFulfilled location deliveryEta inventory combos';

    const promise = Shop.findById(sid)
      .select(PUBLIC_MENU_PROJECTION)
      .populate('inventory.product', 'name brand category subCategory mrp qnty emoji image isVeg itemGroupId barcode searchTags')
      .populate('combos.productIds', 'name mrp image qnty')
      .lean()
      .then(doc => {
        if (doc) {
          shopFullMenuCache.set(sid, { data: doc, expiresAt: Date.now() + 60 * 1000, inFlight: null });
        } else {
          shopFullMenuCache.delete(sid);
        }
        return doc;
      })
      .catch(err => {
        shopFullMenuCache.delete(sid);
        throw err;
      });

    shopFullMenuCache.set(sid, { data: null, expiresAt: 0, inFlight: promise });
    res.json(await promise);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
// Fast checkout summary endpoint for Cart.jsx: returns shop info, UPI ID, open status,
// and an unpopulated inventory array (product ID + inStock + sellingPrice) in <15 KB instead of 4.4 MB!
app.get("/shops/:id/checkout-info", async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: "Invalid shop id" });
    }
    const shop = await Shop.findById(req.params.id)
      .select('name isOpen acceptsPreOrders isAcceptingOrders shopImage operatingHours fullAddress pincode location upiId gst fssai coinsRedeemEnabled coinsEarnEnabled deliveryEnabledByAdmin deliveryActive deliveryMinOrder deliveryFee deliveryMaxDistanceKm deliveryEstimatedMins inventory.product inventory.inStock inventory.sellingPrice')
      .lean();
    if (!shop) return res.status(404).json({ error: "Shop not found" });
    res.json(shop);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Slim variant for the customer feed/list views — strips description, ingredients,
// manufacturer fields, nutrition, searchTags, barcode, and bulkOffer that the customer feed never renders.
// ProductModal lazily refetches the full doc via GET /master-products/:id when opened.
app.get("/shops/:id/menu/lean", async (req, res) => {
  try {
    res.set("Cache-Control", "public, max-age=60, stale-while-revalidate=120");
    const sid = String(req.params.id || '');
    const cached = shopLeanMenuCache.get(sid);
    if (cached && cached.data && Date.now() < cached.expiresAt) {
      return res.json(cached.data);
    }
    if (cached && cached.inFlight) {
      const data = await cached.inFlight;
      return res.json(data);
    }

    const promise = Shop.findById(sid)
      .select('name isOpen acceptsPreOrders isAcceptingOrders shopImage operatingHours fullAddress pincode upiId rating totalReviews coinsRedeemEnabled coinsEarnEnabled deliveryEnabledByAdmin deliveryActive deliveryFee inventoryMode inventory.product inventory.sellingPrice inventory.stockCount inventory.inStock inventory.isFeatured inventory.featuredRank combos')
      .populate({ path: 'inventory.product', select: SHOP_FEED_LEAN_PRODUCT_SELECT })
      .populate({ path: 'combos.productIds', select: SHOP_FEED_LEAN_PRODUCT_SELECT })
      .lean()
      .then(doc => {
        if (doc) {
          shopLeanMenuCache.set(sid, { data: doc, expiresAt: Date.now() + 5 * 60 * 1000, inFlight: null });
        } else {
          shopLeanMenuCache.delete(sid);
        }
        return doc;
      })
      .catch(err => {
        shopLeanMenuCache.delete(sid);
        throw err;
      });

    shopLeanMenuCache.set(sid, { data: null, expiresAt: 0, inFlight: promise });
    const shop = await promise;
    res.json(shop);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// 🛒 SERVER-SIDE GROCERY SYNONYMS, NORMALIZATION, FUZZY & RELEVANCE ENGINE
const BACKEND_GROCERY_SYNONYMS = {
  'haldi': ['turmeric', 'turmeric powder'],
  'turmeric': ['haldi'],
  'doodh': ['milk'],
  'dudh': ['milk'],
  'milk': ['doodh', 'dudh'],
  'aata': ['atta', 'flour', 'wheat', 'chakki atta'],
  'atta': ['aata', 'flour', 'wheat', 'chakki atta'],
  'flour': ['atta', 'aata', 'maida'],
  'besan': ['gram flour', 'chana flour'],
  'suji': ['semolina', 'sooji', 'rava'],
  'sooji': ['semolina', 'suji', 'rava'],
  'rava': ['semolina', 'suji', 'sooji'],
  'chawal': ['rice', 'basmati', 'chaawal'],
  'chaawal': ['rice', 'basmati', 'chawal'],
  'rice': ['chawal', 'chaawal', 'basmati'],
  'poha': ['flattened rice', 'chivda', 'pohe'],
  'dal': ['lentils', 'pulses', 'daal', 'toor', 'arhar', 'moong', 'urad', 'chana'],
  'daal': ['lentils', 'pulses', 'dal', 'toor', 'arhar', 'moong'],
  'toor': ['arhar', 'tuvar', 'dal'],
  'arhar': ['toor', 'tuvar', 'dal'],
  'moong': ['mung', 'dal'],
  'chana': ['gram', 'chickpeas', 'chhole', 'chole'],
  'chole': ['chana', 'chickpeas', 'chhole'],
  'chhole': ['chana', 'chickpeas', 'chole'],
  'rajma': ['kidney beans'],
  'namak': ['salt', 'tata salt'],
  'salt': ['namak'],
  'tel': ['oil', 'cooking oil', 'mustard oil', 'refined oil'],
  'tail': ['oil', 'tel'],
  'oil': ['tel', 'cooking oil', 'mustard oil', 'refined oil'],
  'ghee': ['clarified butter', 'desi ghee'],
  'butter': ['makhan', 'amul butter'],
  'makhan': ['butter'],
  'mirch': ['chilli', 'mirchi', 'chilly'],
  'mirchi': ['chilli', 'mirch', 'chilly'],
  'chilli': ['mirch', 'mirchi', 'chilly'],
  'chilly': ['mirch', 'mirchi', 'chilli'],
  'dhaniya': ['coriander', 'dhania'],
  'dhania': ['coriander', 'dhaniya'],
  'coriander': ['dhaniya', 'dhania'],
  'jeera': ['cumin', 'zeera'],
  'zeera': ['cumin', 'jeera'],
  'cumin': ['jeera', 'zeera'],
  'hing': ['asafoetida'],
  'adrak': ['ginger'],
  'lahsun': ['garlic', 'lassan'],
  'garlic': ['lahsun', 'lassan'],
  'elaichi': ['cardamom'],
  'sabun': ['soap', 'bathing bar', 'body wash'],
  'soap': ['sabun', 'bathing bar', 'body wash'],
  'shampoo': ['hair wash'],
  'cheeni': ['sugar', 'chini', 'shakar'],
  'chini': ['sugar', 'cheeni', 'shakar'],
  'sugar': ['cheeni', 'chini', 'shakar'],
  'gud': ['jaggery', 'gur'],
  'gur': ['jaggery', 'gud'],
  'jaggery': ['gud', 'gur'],
  'anda': ['egg', 'eggs'],
  'ande': ['egg', 'eggs'],
  'egg': ['anda', 'ande', 'eggs'],
  'eggs': ['anda', 'ande', 'egg'],
  'dahi': ['curd', 'yogurt'],
  'curd': ['dahi', 'yogurt'],
  'paneer': ['cottage cheese'],
  'cheese': ['paneer', 'cheese slice'],
  'chaas': ['buttermilk', 'lassi'],
  'lassi': ['buttermilk', 'chaas'],
  'bread': ['pav', 'bun', 'loaf'],
  'pav': ['bread', 'bun'],
  'chai': ['tea', 'chai patti'],
  'chay': ['tea', 'chai'],
  'tea': ['chai', 'chai patti'],
  'coffee': ['nescafe', 'bru'],
  'paani': ['water', 'mineral water', 'bisleri'],
  'pani': ['water', 'bisleri'],
  'water': ['paani', 'pani', 'bisleri'],
  'cold drink': ['soda', 'coke', 'pepsi', 'sprite', 'soft drink'],
  'biskut': ['biscuit', 'cookies'],
  'biskit': ['biscuit', 'cookies'],
  'biscuit': ['cookies', 'biskut', 'biskit'],
  'cookies': ['biscuit', 'biskut'],
  'namkeen': ['bhujia', 'mixture', 'sev', 'chips', 'snacks'],
  'bhujia': ['namkeen', 'sev'],
  'chips': ['chip', 'wafers', 'crisps', 'lays', 'kurkure'],
  'wafers': ['chips', 'chip'],
  'chocolate': ['chocolates', 'cadbury', 'dairy milk'],
  'mithai': ['sweets'],
  'magi': ['maggi', 'noodles'],
  'maggi': ['noodles', 'noodle', 'magi'],
  'noodles': ['noodle', 'maggi', 'yippee'],
  'ketchup': ['sauce', 'tomato sauce'],
  'sauce': ['ketchup', 'tomato sauce'],
  'pyaz': ['onion', 'pyaaz', 'kanda'],
  'pyaaz': ['onion', 'pyaz', 'kanda'],
  'onion': ['pyaz', 'pyaaz', 'kanda'],
  'aloo': ['potato', 'aalu', 'batata'],
  'potato': ['aloo', 'aalu'],
  'tamatar': ['tomato'],
  'tomato': ['tamatar'],
  'nimbu': ['lemon'],
  'lemon': ['nimbu'],
  'seb': ['apple'],
  'kela': ['banana'],
  'aam': ['mango'],
  'agarbatti': ['incense sticks', 'dhoop'],
  'machis': ['matchbox', 'matches'],
  'matchbox': ['machis', 'matches'],
  'surf': ['detergent', 'washing powder'],
  'detergent': ['surf', 'washing powder', 'tide', 'ariel'],
  'bartan': ['dishwash', 'vim'],
  'dishwash': ['vim', 'bartan'],
  'colgate': ['toothpaste', 'toothbrush', 'paste'],
  'toothpaste': ['colgate', 'paste'],
  'harpic': ['toilet cleaner', 'cleaner'],
  'pocha': ['floor cleaner', 'lizol'],
  'kaju': ['cashew', 'cashews'],
  'cashew': ['kaju'],
  'cashews': ['kaju'],
  'badam': ['almond', 'almonds'],
  'badaam': ['almond', 'almonds'],
  'almond': ['badam', 'badaam'],
  'almonds': ['badam', 'badaam'],
  'kishmish': ['raisin', 'raisins'],
  'raisin': ['kishmish'],
  'raisins': ['kishmish'],
};

const BACKEND_STOP_WORDS = new Set([
  'of', 'and', 'the', 'in', 'for', 'with', 'to', 'at', 'by', 'from',
  'pack', 'packet', 'pkt', 'pcs', 'pc', 'piece', 'pieces', 'box', 'item', 'unit',
  'wala', 'wali', 'vale', 'wale', 'ka', 'ki', 'ke', 'ko', 'se', 'me', 'mein',
  'karo', 'chahiye', 'bhejo', 'de', 'do', 'lao', 'rs', 'rupees',
  'gram', 'gm', 'gms', 'kg', 'kgs', 'ml', 'ltr', 'liter', 'litre'
]);

const BACKEND_DIRECT_STEMS = {
  'eggs': 'egg', 'biscuits': 'biscuit', 'cookies': 'cookie', 'chips': 'chip',
  'wafers': 'wafer', 'noodles': 'noodle', 'chocolates': 'chocolate', 'soaps': 'soap',
  'drinks': 'drink', 'juices': 'juice', 'spices': 'spice', 'masalas': 'masala',
  'pulses': 'pulse', 'dals': 'dal', 'daals': 'daal', 'tomatoes': 'tomato',
  'potatoes': 'potato', 'onions': 'onion', 'chillies': 'chilli', 'pastas': 'pasta',
  'diapers': 'diaper', 'pads': 'pad', 'matches': 'match', 'bottles': 'bottle',
  'pouches': 'pouch', 'packets': 'packet', 'boxes': 'box', 'cashews': 'cashew',
  'almonds': 'almond', 'raisins': 'raisin',
};
const BACKEND_STEM_EXCLUSIONS = new Set(['lays', 'pepsi', 'amul', 'tous', 'status', 'glass', 'grass', 'lotus', 'kiss']);

const backendStemWord = (word) => {
  if (!word) return '';
  const w = String(word).toLowerCase().trim();
  if (w.length <= 3) return w;
  if (BACKEND_DIRECT_STEMS[w]) return BACKEND_DIRECT_STEMS[w];
  if (BACKEND_STEM_EXCLUSIONS.has(w)) return w;
  if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y';
  if (w.endsWith('es') && w.length > 4 && (w.endsWith('shes') || w.endsWith('ches') || w.endsWith('sses') || w.endsWith('xes'))) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss') && w.length > 3) return w.slice(0, -1);
  return w;
};

const normBackendText = (str) => {
  if (!str) return '';
  return String(str)
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/(\d+(?:\.\d+)?)\s*(ml|ltr|litres?|liter|l|gms?|grams?|g|kgs?|kg|pieces?|pcs?)\b/g, (_, num, unit) => {
      let u = unit;
      if (u === 'gm' || u === 'gms' || u === 'gram' || u === 'grams') u = 'g';
      else if (u === 'kgs') u = 'kg';
      else if (u === 'ltr' || u === 'liter' || u === 'litre' || u === 'litres') u = 'l';
      else if (u === 'pcs' || u === 'piece' || u === 'pieces') u = 'pc';
      return `${num}${u}`;
    })
    .replace(/\s+/g, ' ')
    .trim();
};

const escapeBackendRegex = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const hasWordBoundary = (haystack, word) => {
  if (!haystack || !word) return false;
  if (haystack === word) return true;
  const padded = ` ${haystack} `;
  return padded.includes(` ${word} `);
};

// Fast bounded Damerau-Levenshtein distance for typo tolerance
const boundedEditDist = (a, b, maxDist) => {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (a === b) return 0;

  let prev2 = new Array(lb + 1);
  let prev = new Array(lb + 1);
  let curr = new Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;

  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      let val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === cb) {
        val = Math.min(val, prev2[j - 2] + 1);
      }
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev2;
    prev2 = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[lb];
};

const prepareBackendSearchQuery = (raw) => {
  const qRaw = String(raw || '').trim().toLowerCase();
  const qNorm = normBackendText(qRaw);
  const rawTokens = qNorm ? qNorm.split(' ').filter(Boolean) : [];
  const meaningful = rawTokens.filter(t => !BACKEND_STOP_WORDS.has(t));
  const baseTokens = (meaningful.length > 0 ? meaningful : rawTokens).map(backendStemWord);
  const cleanTokens = Array.from(new Set(baseTokens)).slice(0, 8);

  const tokenSynGroups = cleanTokens.map(tok => {
    const set = new Set([tok]);
    const syns = BACKEND_GROCERY_SYNONYMS[tok];
    if (Array.isArray(syns)) {
      syns.forEach(s => {
        normBackendText(s).split(' ').filter(Boolean).forEach(part => set.add(backendStemWord(part)));
      });
    }
    return Array.from(set);
  });

  // Phrase-level synonyms (e.g. "cold drink")
  const phraseSyns = [];
  const fullPhrase = cleanTokens.join(' ');
  if (BACKEND_GROCERY_SYNONYMS[fullPhrase]) {
    BACKEND_GROCERY_SYNONYMS[fullPhrase].forEach(s => phraseSyns.push(normBackendText(s)));
  }

  const isDairyIntent = cleanTokens.some(t => ['milk', 'doodh', 'dudh', 'curd', 'dahi', 'paneer', 'butter', 'cheese', 'egg', 'anda', 'bread'].includes(t));
  const isStapleIntent = cleanTokens.some(t => ['atta', 'aata', 'flour', 'rice', 'chawal', 'dal', 'daal', 'oil', 'tel', 'haldi', 'turmeric', 'masala', 'salt', 'namak', 'sugar', 'cheeni'].includes(t));

  return {
    qRaw,
    qNorm,
    qCompact: qNorm.replace(/\s+/g, ''),
    cleanTokens,
    tokenSynGroups,
    phraseSyns,
    isDairyIntent,
    isStapleIntent,
  };
};

const buildProductSearchDoc = (p) => {
  const nameNorm = normBackendText(p?.name);
  const brandNorm = normBackendText(p?.brand);
  const qntyNorm = normBackendText(p?.qnty);
  const catExtras = Array.isArray(p?.extraCategories) ? p.extraCategories.join(' ') : '';
  const subExtras = Array.isArray(p?.extraSubCategories) ? p.extraSubCategories.join(' ') : '';
  const catNorm = normBackendText(`${p?.category || ''} ${catExtras}`);
  const subNorm = normBackendText(`${p?.subCategory || ''} ${subExtras}`);
  const tagsRaw = Array.isArray(p?.searchTags) ? p.searchTags.join(' ') : String(p?.searchTags || '');
  const tagsNorm = normBackendText(tagsRaw);
  const barcodeLower = String(p?.barcode || '').trim().toLowerCase();
  const haystack = `${nameNorm} ${brandNorm} ${qntyNorm} ${catNorm} ${subNorm} ${barcodeLower} ${tagsNorm}`.trim();
  const compactNameBrand = `${nameNorm}${brandNorm}${qntyNorm}`.replace(/\s+/g, '');

  const wordSet = new Set();
  for (const w of `${nameNorm} ${brandNorm} ${tagsNorm} ${qntyNorm}`.split(' ')) {
    if (w && w.length >= 3) {
      wordSet.add(w);
      const stemmed = backendStemWord(w);
      if (stemmed.length >= 3) wordSet.add(stemmed);
    }
  }

  return {
    nameNorm,
    brandNorm,
    qntyNorm,
    catNorm,
    subNorm,
    tagsNorm,
    barcodeLower,
    haystack,
    compactNameBrand,
    words: Array.from(wordSet),
  };
};

const scoreBackendProduct = (doc, qMeta, allowFuzzy = true) => {
  if (!doc || !qMeta || qMeta.cleanTokens.length === 0) return 0;

  // 1. Exact or partial barcode hit
  if (doc.barcodeLower) {
    if (doc.barcodeLower === qMeta.qRaw) return 1000;
    if (qMeta.qRaw.length >= 3 && doc.barcodeLower.includes(qMeta.qRaw)) return 550;
  }

  // 2. False-positive guard: haldi should not match haldiram unless turmeric/haldi word present
  if (qMeta.cleanTokens.includes('haldi') && !doc.haystack.includes('turmeric') && !hasWordBoundary(doc.nameNorm, 'haldi') && !hasWordBoundary(doc.tagsNorm, 'haldi')) {
    if (doc.brandNorm.includes('haldiram') || doc.nameNorm.includes('haldiram')) return -1;
  }

  let directHits = 0;
  let synonymHits = 0;
  let fuzzyHits = 0;
  let fuzzyPenalty = 0;

  for (let i = 0; i < qMeta.cleanTokens.length; i++) {
    const tok = qMeta.cleanTokens[i];
    const synGroup = qMeta.tokenSynGroups[i];

    if (doc.haystack.includes(tok) || (tok.length >= 4 && doc.compactNameBrand.includes(tok))) {
      directHits++;
      continue;
    }

    let matchedSyn = false;
    for (let s = 1; s < synGroup.length; s++) {
      const syn = synGroup[s];
      if (hasWordBoundary(doc.haystack, syn) || doc.haystack.includes(syn)) {
        matchedSyn = true;
        break;
      }
    }
    if (matchedSyn) {
      synonymHits++;
      continue;
    }

    // Phrase synonym fallback
    if (qMeta.phraseSyns.some(ps => ps && doc.haystack.includes(ps))) {
      synonymHits++;
      continue;
    }

    // Compact no-space query fallback (e.g. "dairymilk", "parleg")
    if (qMeta.cleanTokens.length === 1 && qMeta.qCompact.length >= 5 && doc.compactNameBrand.includes(qMeta.qCompact)) {
      directHits++;
      continue;
    }

    // Bounded typo tolerance (only for tokens length >= 4)
    if (allowFuzzy && tok.length >= 4) {
      const maxDist = tok.length >= 6 ? 2 : 1;
      let bestDist = maxDist + 1;
      for (const w of doc.words) {
        if (Math.abs(w.length - tok.length) > maxDist) continue;
        // Require at least first char OR second char match for 1-typo speed & precision
        if (w.charCodeAt(0) !== tok.charCodeAt(0) && (tok.length < 5 || w.charCodeAt(1) !== tok.charCodeAt(1))) continue;
        const d = boundedEditDist(tok, w, maxDist);
        if (d < bestDist) {
          bestDist = d;
          if (bestDist === 1) break;
        }
      }
      if (bestDist <= maxDist) {
        fuzzyHits++;
        fuzzyPenalty += bestDist * 15;
        continue;
      }
    }

    return -1; // This token didn't match at all
  }

  let score = 50;
  if (fuzzyHits > 0 && directHits === 0 && synonymHits === 0) {
    score = 35 - fuzzyPenalty;
  } else if (fuzzyHits > 0) {
    score -= fuzzyPenalty;
  }

  // Exact / prefix / boundary title boosts
  if (doc.nameNorm === qMeta.qNorm) score += 320;
  else if (doc.nameNorm.startsWith(qMeta.qNorm)) score += 190;
  else if (hasWordBoundary(doc.nameNorm, qMeta.qNorm) || doc.nameNorm.includes(qMeta.qNorm)) score += 120;
  else if (qMeta.qCompact.length >= 5 && doc.compactNameBrand.includes(qMeta.qCompact)) score += 110;

  for (let i = 0; i < qMeta.cleanTokens.length; i++) {
    const tok = qMeta.cleanTokens[i];
    if (hasWordBoundary(doc.nameNorm, tok)) score += 65;
    else if (doc.nameNorm.includes(tok)) score += 35;

    if (hasWordBoundary(doc.brandNorm, tok)) score += 45;
    else if (doc.brandNorm.includes(tok)) score += 25;

    if (hasWordBoundary(doc.qntyNorm, tok) || doc.qntyNorm.includes(tok)) score += 45;
    if (hasWordBoundary(doc.tagsNorm, tok) || doc.tagsNorm.includes(tok)) score += 35;
    if (doc.catNorm.includes(tok) || doc.subNorm.includes(tok)) score += 15;

    const synGroup = qMeta.tokenSynGroups[i];
    for (let s = 1; s < synGroup.length; s++) {
      const syn = synGroup[s];
      if (hasWordBoundary(doc.nameNorm, syn)) { score += 75; break; }
      if (hasWordBoundary(doc.tagsNorm, syn)) { score += 35; break; }
    }
  }

  // Category intent boost (e.g. "milk" -> Dairy above "Milk Bikis" / "Dairy Milk")
  if (qMeta.isDairyIntent) {
    if (doc.catNorm.includes('dairy')) {
      score += 140;
      if (['milk', 'curd', 'paneer', 'butter', 'cheese', 'egg'].some(k => hasWordBoundary(doc.nameNorm, k))) {
        score += 50;
      }
    } else if (doc.nameNorm.includes('biscuit') || doc.nameNorm.includes('cookie') || doc.nameNorm.includes('chocolate') || doc.nameNorm.includes('candy') || doc.catNorm.includes('chocolate') || doc.catNorm.includes('sweet')) {
      score -= 45;
    }
  }
  if (qMeta.isStapleIntent) {
    if (doc.catNorm.includes('atta') || doc.catNorm.includes('dal') || doc.catNorm.includes('rice') || doc.catNorm.includes('oil') || doc.catNorm.includes('spices') || doc.catNorm.includes('masala')) {
      score += 120;
    }
  }

  return Math.max(1, score);
};

// 🚀 Server-side paginated search & category/brand filter for a shop's inventory (scales to 10,000+ items)
app.get("/shops/:id/search", async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: "Invalid shop id" });
    }
    const qRaw = String(req.query.q || "").trim();
    const categoryRaw = String(req.query.category || "").trim().toLowerCase();
    const subCategoryRaw = String(req.query.subCategory || "").trim().toLowerCase();
    const brandRaw = String(req.query.brand || "").trim().toLowerCase();
    const inStockOnly = req.query.inStock === "true";
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 40));

    const shop = await Shop.findById(req.params.id)
      .select('inventory')
      .populate({ path: 'inventory.product', select: 'name brand category subCategory section image mrp qnty emoji itemGroupId searchTags barcode isVeg' })
      .lean();
    if (!shop) return res.status(404).json({ error: "Shop not found" });

    const qMeta = qRaw ? prepareBackendSearchQuery(qRaw) : null;
    const matched = [];

    for (const inv of (shop.inventory || [])) {
      const p = inv?.product;
      if (!p || !p.name) continue;
      if (inStockOnly && inv.inStock === false) continue;

      if (categoryRaw && !(p.category || "").toLowerCase().includes(categoryRaw)) continue;
      if (subCategoryRaw && (p.subCategory || "").toLowerCase() !== subCategoryRaw) continue;
      if (brandRaw && (p.brand || "").toLowerCase() !== brandRaw) continue;

      let score = 0;
      if (qMeta && qMeta.cleanTokens.length > 0) {
        const doc = buildProductSearchDoc(p);
        score = scoreBackendProduct(doc, qMeta, true);
        if (score <= 0) continue;
      }

      if (inv.inStock !== false) score += 40;
      else score -= 80;
      if (inv.isFeatured) score += 15;

      const mrpVal = Number(p.mrp) || 0;
      const sellVal = Number(inv.sellingPrice) || mrpVal;
      const discountPercent = (mrpVal > 0 && sellVal < mrpVal)
        ? Math.round(((mrpVal - sellVal) / mrpVal) * 100)
        : 0;

      matched.push({
        ...p,
        sellingPrice: sellVal,
        inStock: inv.inStock !== false,
        stockCount: inv.stockCount || 0,
        isFeatured: Boolean(inv.isFeatured),
        featuredRank: inv.featuredRank ?? 999,
        discountPercent,
        _score: score,
      });
    }

    matched.sort((a, b) => {
      if (b._score !== a._score) return b._score - a._score;
      return (a.name || "").localeCompare(b.name || "");
    });

    const total = matched.length;
    const start = (page - 1) * limit;
    const items = matched.slice(start, start + limit).map(({ _score, ...rest }) => rest);

    res.json({
      items,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      hasMore: start + items.length < total,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
app.post("/shops/:shopId/inventory", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Cannot edit another shop's inventory" });
    }
    const { productId, sellingPrice, purchasePrice, inStock, isFeatured, featuredRank, stockCount, expiryDate, minStockLevel, gstRate, hsnCode } = req.body;
    if (!productId || !mongoose.isValidObjectId(productId)) {
      return res.status(400).json({ error: "Valid productId required." });
    }
    let priceVal;
    if (sellingPrice !== undefined) {
      priceVal = Number(sellingPrice);
      if (!Number.isFinite(priceVal) || priceVal < 0) {
        return res.status(400).json({ error: "sellingPrice must be a non-negative number." });
      }
    }
    let costVal;
    if (purchasePrice !== undefined && purchasePrice !== null && purchasePrice !== '') {
      const parsedCost = round2(Number(purchasePrice));
      if (!Number.isFinite(parsedCost) || parsedCost < 0) {
        return res.status(400).json({ error: "purchasePrice must be a non-negative number." });
      }
      costVal = parsedCost;
    }
    let expiryVal;
    let hasExpiryUpdate = false;
    if (expiryDate !== undefined) {
      hasExpiryUpdate = true;
      if (!expiryDate) {
        expiryVal = null;
      } else {
        const parsedExp = new Date(expiryDate);
        if (!Number.isNaN(parsedExp.getTime())) {
          expiryVal = parsedExp;
        }
      }
    }
    let minStockVal;
    if (minStockLevel !== undefined && minStockLevel !== null && minStockLevel !== '') {
      const parsedMin = Math.max(0, Math.round(Number(minStockLevel) || 0));
      minStockVal = parsedMin;
    }
    let hasGstUpdate = false;
    let gstRateVal = null;
    if (gstRate !== undefined) {
      hasGstUpdate = true;
      if (gstRate === null || gstRate === '') {
        gstRateVal = null;
      } else {
        const parsedGst = Number(gstRate);
        if (Number.isFinite(parsedGst) && parsedGst >= 0 && parsedGst <= 28) {
          gstRateVal = parsedGst;
        }
      }
    }
    let hasHsnUpdate = false;
    let hsnVal = '';
    if (hsnCode !== undefined) {
      hasHsnUpdate = true;
      hsnVal = String(hsnCode || '').trim().toUpperCase().slice(0, 12);
    }
    let stockCountVal;
    if (stockCount !== undefined && stockCount !== null && stockCount !== '') {
      const parsedStock = round3(Number(stockCount));
      if (!Number.isFinite(parsedStock) || parsedStock < 0) {
        return res.status(400).json({ error: "stockCount must be a non-negative number." });
      }
      stockCountVal = parsedStock;
    }

    const shop = await Shop.findById(req.params.shopId);
    if (!shop) return res.status(404).json({ error: "Shop not found." });
    const isStockMode = shop.inventoryMode === 'stock_count';
    const existingIndex = shop.inventory.findIndex(item => item.product && item.product.toString() === productId);
    let resolvedInStock = inStock !== undefined ? Boolean(inStock) : undefined;
    let resolvedStockCount = stockCountVal;

    if (existingIndex > -1) {
      const existingItem = shop.inventory[existingIndex];
      const updateData = {};
      if (priceVal !== undefined) updateData[`inventory.${existingIndex}.sellingPrice`] = priceVal;
      if (costVal !== undefined) updateData[`inventory.${existingIndex}.purchasePrice`] = costVal;
      if (hasExpiryUpdate) updateData[`inventory.${existingIndex}.expiryDate`] = expiryVal;
      if (minStockVal !== undefined) updateData[`inventory.${existingIndex}.minStockLevel`] = minStockVal;
      if (hasGstUpdate) updateData[`inventory.${existingIndex}.gstRate`] = gstRateVal;
      if (hasHsnUpdate) updateData[`inventory.${existingIndex}.hsnCode`] = hsnVal;
      if (stockCountVal !== undefined) {
        updateData[`inventory.${existingIndex}.stockCount`] = stockCountVal;
        if (isStockMode && stockCountVal === 0) {
          resolvedInStock = false;
        } else if (isStockMode && stockCountVal > 0 && inStock === undefined) {
          resolvedInStock = true;
        }
      }
      if (resolvedInStock !== undefined) {
        updateData[`inventory.${existingIndex}.inStock`] = resolvedInStock;
      } else {
        resolvedInStock = Boolean(existingItem.inStock);
      }
      if (resolvedStockCount === undefined) {
        resolvedStockCount = Number(existingItem.stockCount) || 0;
      }
      if (isFeatured !== undefined) updateData[`inventory.${existingIndex}.isFeatured`] = Boolean(isFeatured);
      if (featuredRank !== undefined) updateData[`inventory.${existingIndex}.featuredRank`] = Number(featuredRank);
      await Shop.updateOne({ _id: req.params.shopId }, { $set: updateData });
    } else {
      if (priceVal === undefined) {
        return res.status(400).json({ error: "sellingPrice required when adding a new inventory item." });
      }
      const initStock = stockCountVal !== undefined ? stockCountVal : 0;
      const initInStock = isStockMode && stockCountVal !== undefined
        ? (stockCountVal > 0)
        : (inStock !== undefined ? Boolean(inStock) : true);
      resolvedInStock = initInStock;
      resolvedStockCount = initStock;
      await Shop.updateOne({ _id: req.params.shopId }, {
        $push: {
          inventory: {
            product: productId,
            sellingPrice: priceVal,
            purchasePrice: costVal !== undefined ? costVal : 0,
            stockCount: initStock,
            minStockLevel: minStockVal !== undefined ? minStockVal : 5,
            ...(hasExpiryUpdate ? { expiryDate: expiryVal } : {}),
            ...(hasGstUpdate ? { gstRate: gstRateVal } : {}),
            ...(hasHsnUpdate ? { hsnCode: hsnVal } : {}),
            inStock: initInStock,
            isFeatured: Boolean(isFeatured),
            featuredRank: featuredRank !== undefined ? Number(featuredRank) : 999,
          }
        }
      });
    }
    // ⚡ FIX #5 — Return instant confirmation instead of re-populating 5,800+ items.
    // Re-joining all products took 75s and froze the entire server on every click!
    invalidateShopLeanMenuCache(req.params.shopId);
    res.json({
      success: true,
      productId,
      sellingPrice: priceVal,
      ...(costVal !== undefined ? { purchasePrice: costVal } : {}),
      ...(hasExpiryUpdate ? { expiryDate: expiryVal } : {}),
      ...(minStockVal !== undefined ? { minStockLevel: minStockVal } : {}),
      ...(hasGstUpdate ? { gstRate: gstRateVal } : {}),
      ...(hasHsnUpdate ? { hsnCode: hsnVal } : {}),
      stockCount: resolvedStockCount,
      inStock: resolvedInStock !== undefined ? resolvedInStock : true,
      isFeatured: isFeatured !== undefined ? Boolean(isFeatured) : false,
      featuredRank: featuredRank !== undefined ? Number(featuredRank) : undefined,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post("/shops/:shopId/inventory/featured-ranks", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Cannot edit another shop's inventory" });
    }
    const { ranks } = req.body; // array of { productId, featuredRank }
    if (!Array.isArray(ranks)) {
      return res.status(400).json({ error: "ranks array required." });
    }
    const shop = await Shop.findById(req.params.shopId);
    if (!shop) return res.status(404).json({ error: "Shop not found." });

    const updateData = {};
    ranks.forEach(({ productId, featuredRank }) => {
      const idx = shop.inventory.findIndex(item => item.product && item.product.toString() === productId);
      if (idx > -1 && featuredRank !== undefined) {
        updateData[`inventory.${idx}.featuredRank`] = Number(featuredRank);
      }
    });

    if (Object.keys(updateData).length > 0) {
      await Shop.updateOne({ _id: req.params.shopId }, { $set: updateData });
    }
    // ⚡ FIX #5 — slim inventory response (same as inventory POST)
    res.json(await getPopulatedInventory(req.params.shopId));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete("/shops/:shopId/inventory/:productId", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Cannot edit another shop's inventory" });
    }
    await Shop.updateOne(
      { _id: req.params.shopId },
      { $pull: { inventory: { product: req.params.productId } } }
    );
    // ⚡ FIX #5 — Return instant confirmation instead of re-populating 5,800+ items
    invalidateShopLeanMenuCache(req.params.shopId);
    res.json({ success: true, removedProductId: req.params.productId });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// 📦 Paginated Master Catalog products NOT yet in this shop's inventory
// Supports relevance ranking, pack size (qnty), searchTags, Hinglish synonyms, stemming, and typo tolerance.
app.get("/shops/:shopId/available-master-products", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Cannot view another shop's catalog" });
    }
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const qRaw = String(req.query.q || "").trim();

    const [shop, catalogBundle] = await Promise.all([
      Shop.findById(req.params.shopId).select("inventory.product").lean(),
      getMasterCatalogWithDocs(),
    ]);
    if (!shop) return res.status(404).json({ error: "Shop not found." });

    const { list: allMaster, searchDocs } = catalogBundle;

    const inShopIds = new Set(
      (shop.inventory || [])
        .map(item => (item?.product ? String(item.product) : ""))
        .filter(Boolean)
    );

    const qMeta = qRaw ? prepareBackendSearchQuery(qRaw) : null;
    const hasQuery = Boolean(qMeta && qMeta.cleanTokens.length > 0);

    let items;
    let totalMissing;

    if (!hasQuery) {
      const missing = [];
      for (let i = 0; i < allMaster.length; i++) {
        const m = allMaster[i];
        if (!m || !m._id) continue;
        if (inShopIds.has(String(m._id))) continue;
        missing.push(m);
      }
      totalMissing = missing.length;
      const skip = (page - 1) * limit;
      items = missing.slice(skip, skip + limit);
    } else {
      const scored = [];
      for (let i = 0; i < allMaster.length; i++) {
        const m = allMaster[i];
        if (!m || !m._id) continue;
        if (inShopIds.has(String(m._id))) continue;
        const score = scoreBackendProduct(searchDocs[i], qMeta, true);
        if (score > 0) {
          scored.push({ item: m, score });
        }
      }
      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return (a.item.name || "").localeCompare(b.item.name || "");
      });
      totalMissing = scored.length;
      const skip = (page - 1) * limit;
      items = scored.slice(skip, skip + limit).map(entry => entry.item);
    }

    const skip = (page - 1) * limit;
    res.json({
      items,
      totalMissing,
      totalCatalog: allMaster.length,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(totalMissing / limit)),
      hasMore: skip + items.length < totalMissing,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 🔍 Fast Full-DB Barcode Lookup: uses MasterProduct { barcode: 1 } index + shop inventory
app.get("/shops/:shopId/barcode-lookup", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Cannot access another shop's inventory" });
    }
    if (!req.shop.canUseBarcodeScanner) {
      return res.status(403).json({ error: "Barcode scanner feature is not enabled for your shop. Ask Admin to enable it." });
    }
    const cleanCode = String(req.query.code || "").trim();
    if (!cleanCode || cleanCode.length < 3) {
      return res.status(400).json({ error: "Valid barcode is required." });
    }

    const [matches, shop] = await Promise.all([
      MasterProduct.find({ barcode: cleanCode })
        .limit(10)
        .select(SHOP_PRODUCT_POPULATE_SELECT)
        .lean(),
      Shop.findById(req.params.shopId)
        .select('inventory.product inventory.sellingPrice inventory.inStock inventory.stockCount inventory.isFeatured inventory.featuredRank localBarcodeCatalog')
        .lean(),
    ]);

    const invMap = new Map();
    for (const item of (shop?.inventory || [])) {
      if (item?.product) invMap.set(String(item.product), item);
    }

    for (const m of matches) {
      const foundInv = invMap.get(String(m._id));
      if (foundInv) {
        return res.json({
          status: 'in_shop',
          barcode: cleanCode,
          masterItem: m,
          invItem: { ...foundInv, product: m },
        });
      }
    }

    if (matches.length > 0) {
      return res.json({
        status: 'in_catalog',
        barcode: cleanCode,
        masterItem: matches[0],
        invItem: null,
      });
    }

    const localMatch = (shop?.localBarcodeCatalog || []).find(
      lb => String(lb?.barcode || '').trim().toLowerCase() === cleanCode.toLowerCase()
    );
    if (localMatch) {
      const prodShape = {
        _id: String(localMatch._id),
        name: localMatch.name,
        brand: localMatch.brand || '',
        category: localMatch.category || '',
        qnty: localMatch.qnty || '1 unit',
        mrp: Number(localMatch.mrp || localMatch.sellingPrice || 0),
        emoji: localMatch.emoji || '🛒',
        image: '',
        barcode: localMatch.barcode,
        isLocalBarcodeItem: true,
      };
      return res.json({
        status: 'in_shop',
        barcode: cleanCode,
        masterItem: prodShape,
        invItem: {
          product: prodShape,
          sellingPrice: Number(localMatch.sellingPrice || localMatch.mrp || 0),
          stockCount: Number(localMatch.stockCount || 0),
          inStock: localMatch.inStock !== false,
          isLocalBarcodeItem: true,
        },
      });
    }

    return res.json({
      status: 'unlinked',
      barcode: cleanCode,
      masterItem: null,
      invItem: null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 🏷️ Shop-Editable Global MasterProduct MRP (gated by Admin permission canEditMrp)
app.patch("/shops/:shopId/products/:productId/mrp", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Cannot edit from another shop" });
    }
    if (req.shop.canEditMrp === false) {
      return res.status(403).json({ error: "Change MRP permission is disabled for your shop. Contact Admin." });
    }
    if (!mongoose.isValidObjectId(req.params.productId)) {
      return res.status(400).json({ error: "Invalid productId." });
    }
    const mrpVal = Number(req.body?.mrp);
    if (!Number.isFinite(mrpVal) || mrpVal <= 0) {
      return res.status(400).json({ error: "MRP must be a positive number." });
    }

    const updated = await MasterProduct.findByIdAndUpdate(
      req.params.productId,
      { $set: { mrp: mrpVal } },
      { new: true }
    ).select(SHOP_PRODUCT_POPULATE_SELECT).lean();

    if (!updated) {
      return res.status(404).json({ error: "Master product not found." });
    }

    invalidateMasterCatalogCache();
    invalidateShopLeanMenuCache();

    res.json({ success: true, product: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 🔫 Scan-to-Link Barcode: permanently links a scanned barcode to an existing MasterProduct
// AND adds/updates it in the shop's inventory in one step! Requires Admin-granted canUseBarcodeScanner.
app.post("/shops/:shopId/barcode-link", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Cannot edit another shop's inventory" });
    }
    if (!req.shop.canUseBarcodeScanner) {
      return res.status(403).json({ error: "Barcode scanner feature is not enabled for your shop. Ask Admin to enable it." });
    }
    const cleanBarcode = String(req.body?.barcode || "").trim();
    const productId = String(req.body?.productId || "").trim();
    const sellingPrice = Number(req.body?.sellingPrice);
    const inStock = req.body?.inStock !== false;
    const forceReassign = req.body?.forceReassign === true;

    if (!cleanBarcode || cleanBarcode.length < 3) {
      return res.status(400).json({ error: "Valid barcode is required." });
    }
    if (!productId || !mongoose.isValidObjectId(productId)) {
      return res.status(400).json({ error: "Valid productId is required." });
    }
    if (!Number.isFinite(sellingPrice) || sellingPrice < 0) {
      return res.status(400).json({ error: "Valid sellingPrice is required." });
    }

    // Prevent duplicate barcode across MasterCatalog before linking
    const conflict = await findBarcodeConflict(cleanBarcode, productId);
    let replacedProducts = [];
    if (conflict) {
      if (!forceReassign) {
        return res.status(409).json({
          error: `Barcode "${cleanBarcode}" is already linked to "${conflict.name}"${conflict.qnty ? ` (${conflict.qnty})` : ""}.`,
          existingProduct: conflict,
        });
      }
      if (req.shop.canReassignBarcode !== true) {
        return res.status(403).json({
          error: "Replacing an existing barcode is disabled for your shop. Ask Admin to enable it or fix it.",
        });
      }
      replacedProducts = await clearBarcodeFromOtherProducts(cleanBarcode, productId);
    }

    // 1. Save barcode onto MasterProduct so future scans across the platform recognize it immediately
    const masterProd = await MasterProduct.findByIdAndUpdate(
      productId,
      { $set: { barcode: cleanBarcode } },
      { new: true }
    );
    if (!masterProd) {
      return res.status(404).json({ error: "Master product not found." });
    }
    invalidateMasterCatalogCache();
    if (replacedProducts.length > 0) invalidateShopLeanMenuCache();

    // 2. Upsert into shop inventory
    const shop = await Shop.findById(req.params.shopId);
    const existingIndex = shop.inventory.findIndex(item => item.product && item.product.toString() === productId);
    if (existingIndex > -1) {
      await Shop.updateOne(
        { _id: req.params.shopId },
        {
          $set: {
            [`inventory.${existingIndex}.sellingPrice`]: sellingPrice,
            [`inventory.${existingIndex}.inStock`]: Boolean(inStock),
          }
        }
      );
    } else {
      await Shop.updateOne(
        { _id: req.params.shopId },
        {
          $push: {
            inventory: {
              product: productId,
              sellingPrice,
              inStock: Boolean(inStock),
              isFeatured: false,
              featuredRank: 999,
            }
          }
        }
      );
    }

    const updatedShop = await getPopulatedInventory(req.params.shopId); // ⚡ FIX #5 — slim response
    res.json({ shop: updatedShop, product: masterProd, replacedProduct: replacedProducts[0] || null });
  } catch (err) {
    return sendBarcodeErrorOr500(res, err, req.body?.barcode, req.body?.productId);
  }
});

// 🔓 Unlink a wrongly assigned barcode from a MasterProduct (gated by Admin permission canReassignBarcode)
app.post("/shops/:shopId/barcode-unlink", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Cannot edit from another shop" });
    }
    if (!req.shop.canUseBarcodeScanner || req.shop.canReassignBarcode !== true) {
      return res.status(403).json({ error: "Replacing/unlinking barcodes is disabled for your shop. Contact Admin." });
    }
    const productId = String(req.body?.productId || "").trim();
    const barcode = String(req.body?.barcode || "").trim();
    if (!productId && !barcode) {
      return res.status(400).json({ error: "productId or barcode is required." });
    }
    let updated = null;
    if (productId && mongoose.isValidObjectId(productId)) {
      updated = await MasterProduct.findByIdAndUpdate(
        productId,
        { $set: { barcode: "" } },
        { new: true }
      ).select(SHOP_PRODUCT_POPULATE_SELECT).lean();
    } else if (barcode) {
      updated = await MasterProduct.findOneAndUpdate(
        { barcode },
        { $set: { barcode: "" } },
        { new: true }
      ).select(SHOP_PRODUCT_POPULATE_SELECT).lean();
    }
    if (!updated) return res.status(404).json({ error: "Master product not found." });
    invalidateMasterCatalogCache();
    invalidateShopLeanMenuCache();
    res.json({ success: true, product: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ⚖️ Add Variant / Pack Size to an existing MasterProduct
// Allows any authenticated shop to add a different weight/pack size (e.g. 35g for ₹10)
// by reusing the master product's photos, category, brand, description, and itemGroupId.
app.post("/shops/:shopId/add-variant", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Cannot edit another shop's inventory" });
    }

    const { baseProductId, qnty, mrp, sellingPrice, name, barcode } = req.body || {};

    if (!baseProductId || !mongoose.isValidObjectId(baseProductId)) {
      return res.status(400).json({ error: "Valid baseProductId is required." });
    }
    const cleanQnty = String(qnty || "").trim();
    if (!cleanQnty) {
      return res.status(400).json({ error: "Pack size / quantity is required (e.g. 35g, 500ml)." });
    }
    const priceVal = Number(sellingPrice);
    if (!Number.isFinite(priceVal) || priceVal <= 0) {
      return res.status(400).json({ error: "Valid sellingPrice is required." });
    }
    const mrpVal = (mrp !== undefined && Number.isFinite(Number(mrp)) && Number(mrp) > 0) ? Number(mrp) : priceVal;

    const baseProduct = await MasterProduct.findById(baseProductId);
    if (!baseProduct) {
      return res.status(404).json({ error: "Base master product not found." });
    }

    // Ensure itemGroupId exists so both original and new variant are grouped together in customer app
    let groupId = baseProduct.itemGroupId ? String(baseProduct.itemGroupId).trim() : "";
    if (!groupId) {
      const rawBrand = (!baseProduct.brand || String(baseProduct.brand).toLowerCase() === 'nan') ? '' : String(baseProduct.brand).toLowerCase().trim();
      let baseClean = String(baseProduct.name || '').toLowerCase()
        .replace(/\b\d+(\.\d+)?\s*(ml|l|ltr|litres?|liter|g|gm|gms|kg|kgs|pcs?|pieces?|pack|units?)\b/gi, '')
        .replace(/[([{\-].*?[)\]}]/g, '')
        .replace(/\b(pouch|tetra\s*pack|tetrapak|bottle|pet\s*bottle|carton|box|jar|can|tin|poly\s*pack)\b/gi, '')
        .trim().replace(/[^a-z0-9]/g, '_').replace(/_+/g, '_').slice(0, 30);
      groupId = 'GRP_' + (rawBrand ? (rawBrand.replace(/[^a-z0-9]/g, '_') + '_') : '') + (baseClean || baseProduct._id.toString().slice(-6)).toUpperCase();

      baseProduct.itemGroupId = groupId;
      await baseProduct.save();
    }

    // Check if variant with this itemGroupId and qnty already exists in MasterProduct
    let variantProduct = await MasterProduct.findOne({
      itemGroupId: groupId,
      qnty: { $regex: new RegExp(`^${escapeRegex(cleanQnty)}$`, 'i') }
    });

    const cleanBarcode = barcode ? String(barcode).trim() : "";
    if (cleanBarcode) {
      const conflict = await findBarcodeConflict(cleanBarcode, variantProduct?._id);
      if (conflict) {
        return res.status(409).json({
          error: `Barcode "${cleanBarcode}" is already linked to "${conflict.name}"${conflict.qnty ? ` (${conflict.qnty})` : ""}.`,
          existingProduct: conflict,
        });
      }
    }

    if (!variantProduct) {
      // Determine variant name
      let variantName = name ? String(name).trim() : "";
      if (!variantName) {
        if (baseProduct.qnty && baseProduct.name.toLowerCase().includes(baseProduct.qnty.toLowerCase())) {
          variantName = baseProduct.name.replace(new RegExp(escapeRegex(baseProduct.qnty), 'i'), cleanQnty);
        } else {
          variantName = `${baseProduct.name} ${cleanQnty}`;
        }
      }

      variantProduct = new MasterProduct({
        name: variantName,
        brand: baseProduct.brand,
        category: baseProduct.category,
        subCategory: baseProduct.subCategory,
        section: baseProduct.section,
        image: baseProduct.image,
        emoji: baseProduct.emoji,
        description: baseProduct.description,
        ingredients: baseProduct.ingredients,
        manufacturer: baseProduct.manufacturer,
        manufactureraddress: baseProduct.manufactureraddress,
        isVeg: baseProduct.isVeg,
        energy: baseProduct.energy,
        protein: baseProduct.protein,
        carbs: baseProduct.carbs,
        sugar: baseProduct.sugar,
        fat: baseProduct.fat,
        itemGroupId: groupId,
        qnty: cleanQnty,
        mrp: mrpVal,
        barcode: cleanBarcode,
        searchTags: Array.isArray(baseProduct.searchTags) ? [...baseProduct.searchTags] : []
      });
      await variantProduct.save();
      invalidateMasterCatalogCache();
    } else {
      if (cleanBarcode && !variantProduct.barcode) {
        variantProduct.barcode = cleanBarcode;
        await variantProduct.save();
        invalidateMasterCatalogCache();
      }
    }

    // Upsert into shop inventory
    const targetProdId = variantProduct._id.toString();
    const shop = await Shop.findById(req.params.shopId);
    const existingIndex = shop.inventory.findIndex(item => item.product && item.product.toString() === targetProdId);

    if (existingIndex > -1) {
      await Shop.updateOne(
        { _id: req.params.shopId },
        {
          $set: {
            [`inventory.${existingIndex}.sellingPrice`]: priceVal,
            [`inventory.${existingIndex}.inStock`]: true,
          }
        }
      );
    } else {
      await Shop.updateOne(
        { _id: req.params.shopId },
        {
          $push: {
            inventory: {
              product: targetProdId,
              sellingPrice: priceVal,
              inStock: true,
              isFeatured: false,
              featuredRank: 999,
            }
          }
        }
      );
    }

    invalidateShopLeanMenuCache(req.params.shopId);
    const updatedShop = await getPopulatedInventory(req.params.shopId);
    res.json({
      success: true,
      shop: updatedShop,
      product: variantProduct,
      sellingPrice: priceVal,
      inStock: true
    });
  } catch (err) {
    console.error("add-variant error:", err);
    return sendBarcodeErrorOr500(res, err, req.body?.barcode);
  }
});

// ============================================================================
// ⚡ FAST COUNTER POS BILLING + STORE KHATA LEDGER ENGINE
// ============================================================================

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
// cleanIndianPhone is hoisted to top near validatePhone

const generateUniqueReferralCode = async (rawName) => {
  const base = String(rawName || "PACK").replace(/[^a-zA-Z]/g, '').substring(0, 4).toUpperCase() || "PACK";
  for (let attempt = 0; attempt < 6; attempt++) {
    const candidate = `${base}${Math.floor(10000 + Math.random() * 90000)}`;
    const exists = await User.exists({ referralCode: candidate });
    if (!exists) return candidate;
  }
  return `PIO${Date.now().toString(36).toUpperCase().slice(-6)}`;
};

// FIFO settlement of oldest Unpaid / PartiallyPaid KHATA orders when a customer pays towards their Khata
const settleKhataOrdersFIFO = async (shopId, cleanPhone, userId, paymentAmount) => {
  let remainingPool = round2(paymentAmount);
  if (remainingPool <= 0) return;

  const orClauses = [];
  if (cleanPhone) orClauses.push({ customerPhone: cleanPhone });
  if (userId && mongoose.isValidObjectId(userId)) orClauses.push({ userId });
  if (orClauses.length === 0) return;

  const openOrders = await Order.find({
    shopId,
    paymentMethod: "KHATA",
    paymentStatus: { $in: ["Unpaid", "PartiallyPaid"] },
    $or: orClauses,
  }).sort({ createdAt: 1 });

  for (const order of openOrders) {
    if (remainingPool <= 0.009) break;
    if (/cancel|reject/i.test(order.status || "")) continue;

    const principal = Number(order.khataAmount) > 0
      ? round2(order.khataAmount)
      : round2(Math.max(0, Number(order.totalAmount || 0) - Number(order.paidAmount || 0)));
    const settledSoFar = round2(order.khataSettledAmount || 0);
    const stillOwed = Math.max(0, round2(principal - settledSoFar));

    if (stillOwed <= 0.009) {
      order.paymentStatus = "Paid";
      await order.save();
      continue;
    }

    const alloc = Math.min(remainingPool, stillOwed);
    order.khataAmount = principal;
    order.khataSettledAmount = round2(settledSoFar + alloc);
    remainingPool = Math.max(0, round2(remainingPool - alloc));

    if (order.khataSettledAmount >= principal - 0.01) {
      order.khataSettledAmount = principal;
      order.paymentStatus = "Paid";
    } else if (Number(order.paidAmount || 0) > 0 || order.khataSettledAmount > 0) {
      order.paymentStatus = "PartiallyPaid";
    }
    await order.save();
  }
};

const round3 = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

// Shared inventory stockCount adjuster for POS bills, Accepted online/parchi orders,
// order proposals, and order cancellations.
const adjustShopStockForItems = async (shopId, items = [], direction = -1, { incrementFulfilled = false, exactEntries = null } = {}) => {
  const qtyByProductId = new Map();
  if (Array.isArray(exactEntries) && exactEntries.length > 0) {
    for (const entry of exactEntries) {
      if (!entry?.productId) continue;
      const pid = String(entry.productId);
      const q = round3(entry.qty);
      if (q > 0 && mongoose.Types.ObjectId.isValid(pid)) {
        qtyByProductId.set(pid, round3((qtyByProductId.get(pid) || 0) + q));
      }
    }
  } else {
    for (const item of items || []) {
      if (!item) continue;
      const orderQty = Math.max(0.001, round3(item.qty || 1));
      if (item.isCombo && Array.isArray(item.comboItems)) {
        for (const ci of item.comboItems) {
          const cpid = ci?.productId ? String(ci.productId) : '';
          if (cpid && mongoose.Types.ObjectId.isValid(cpid)) {
            qtyByProductId.set(cpid, round3((qtyByProductId.get(cpid) || 0) + orderQty));
          }
        }
        continue;
      }
      if (item.isCustomItem || item.isCustomNote) continue;
      const pid = item.productId ? String(item.productId) : '';
      if (pid && mongoose.Types.ObjectId.isValid(pid)) {
        qtyByProductId.set(pid, round3((qtyByProductId.get(pid) || 0) + orderQty));
      }
    }
  }

  const changedInventory = [];
  const deductedEntries = [];
  if (qtyByProductId.size === 0 && !incrementFulfilled) {
    return { changedInventory, deductedEntries };
  }

  const shop = await Shop.findById(shopId);
  if (!shop) return { changedInventory, deductedEntries };

  let invModified = false;
  let localModified = false;
  if (qtyByProductId.size > 0) {
    const isStockMode = shop.inventoryMode === 'stock_count';
    for (const [pid, qty] of qtyByProductId.entries()) {
      const idx = Array.isArray(shop.inventory)
        ? shop.inventory.findIndex(inv => inv?.product && inv.product.toString() === pid)
        : -1;
      if (idx > -1) {
        const currentCount = Number(shop.inventory[idx].stockCount) || 0;
        if (direction < 0) {
          if (currentCount > 0) {
            const nextCount = Math.max(0, round3(currentCount - qty));
            const actualDeducted = round3(currentCount - nextCount);
            shop.inventory[idx].stockCount = nextCount;
            if (isStockMode && nextCount === 0) {
              shop.inventory[idx].inStock = false;
            }
            invModified = true;
            deductedEntries.push({ productId: pid, qty: actualDeducted });
            changedInventory.push({
              productId: pid,
              stockCount: nextCount,
              inStock: Boolean(shop.inventory[idx].inStock),
            });
          } else if (isStockMode && shop.inventory[idx].inStock !== false) {
            shop.inventory[idx].inStock = false;
            invModified = true;
            changedInventory.push({ productId: pid, stockCount: 0, inStock: false });
          }
        } else if (direction > 0) {
          const nextCount = round3(currentCount + qty);
          shop.inventory[idx].stockCount = nextCount;
          if (isStockMode && nextCount > 0) {
            shop.inventory[idx].inStock = true;
          }
          invModified = true;
          changedInventory.push({
            productId: pid,
            stockCount: nextCount,
            inStock: Boolean(shop.inventory[idx].inStock),
          });
        }
        continue;
      }

      // Check shop.localBarcodeCatalog for learned local items
      const localIdx = Array.isArray(shop.localBarcodeCatalog)
        ? shop.localBarcodeCatalog.findIndex(lb => lb?._id && lb._id.toString() === pid)
        : -1;
      if (localIdx > -1) {
        const currentCount = Number(shop.localBarcodeCatalog[localIdx].stockCount) || 0;
        if (direction < 0 && currentCount > 0) {
          const nextCount = Math.max(0, round3(currentCount - qty));
          const actualDeducted = round3(currentCount - nextCount);
          shop.localBarcodeCatalog[localIdx].stockCount = nextCount;
          if (isStockMode && nextCount === 0) {
            shop.localBarcodeCatalog[localIdx].inStock = false;
          }
          localModified = true;
          deductedEntries.push({ productId: pid, qty: actualDeducted });
          changedInventory.push({
            productId: pid,
            stockCount: nextCount,
            inStock: shop.localBarcodeCatalog[localIdx].inStock !== false,
          });
        } else if (direction > 0) {
          const nextCount = round3(currentCount + qty);
          shop.localBarcodeCatalog[localIdx].stockCount = nextCount;
          if (isStockMode && nextCount > 0) {
            shop.localBarcodeCatalog[localIdx].inStock = true;
          }
          localModified = true;
          changedInventory.push({
            productId: pid,
            stockCount: nextCount,
            inStock: shop.localBarcodeCatalog[localIdx].inStock !== false,
          });
        }
      }
    }
  }

  if (incrementFulfilled) {
    shop.totalOrdersFulfilled = (Number(shop.totalOrdersFulfilled) || 0) + 1;
  }
  if (invModified) shop.markModified('inventory');
  if (localModified) shop.markModified('localBarcodeCatalog');
  if (invModified || localModified || incrementFulfilled) {
    await shop.save();
  }
  if (invModified) {
    invalidateShopLeanMenuCache(shopId);
  }
  return { changedInventory, deductedEntries };
};

const KHATA_LAUNCH_DATE = new Date('2026-11-01T00:00:00.000Z');

// Idempotently backfill pre-existing KHATA POS orders created before KhataAccount existed.
// Runs at most once per shop (tracked via shop.khataLegacySynced) so live POS & Khata routes stay fast.
const syncLegacyKhataOrdersForShop = async (shopId) => {
  try {
    const shopFlag = await Shop.findById(shopId).select('khataLegacySynced').lean();
    if (shopFlag?.khataLegacySynced) return;

    const unsynced = await Order.find({
      shopId,
      paymentMethod: "KHATA",
      createdAt: { $gte: KHATA_LAUNCH_DATE },
      "khataSnapshot.synced": { $ne: true },
    })
      .sort({ createdAt: 1 })
      .populate("userId", "name phone");

    if (!unsynced.length) {
      await Shop.updateOne({ _id: shopId }, { $set: { khataLegacySynced: true } });
      return;
    }

    for (const order of unsynced) {
      const shortId = String(order._id).slice(-5).toUpperCase();
      if (/cancel|reject/i.test(order.status || "")) {
        await Order.updateOne({ _id: order._id }, { $set: { "khataSnapshot.synced": true } });
        continue;
      }

      const phone = cleanIndianPhone(order.customerPhone || order.userId?.phone);
      if (!validatePhone(phone)) {
        await Order.updateOne({ _id: order._id }, { $set: { "khataSnapshot.synced": true } });
        continue;
      }

      const alreadyTx = await KhataTransaction.exists({ orderId: order._id });
      const principal = round2(Number(order.khataAmount) > 0 ? order.khataAmount : order.totalAmount);
      const settledAmt = round2(Number(order.khataSettledAmount) || 0);
      const isAlreadyPaid = (order.paymentStatus === "Paid" && order.paymentMethod !== "KHATA" && order.khataRequest?.status !== "accepted") || (settledAmt >= principal && principal > 0);

      if (isAlreadyPaid) {
        // Was already marked paid historically — mark synced and do NOT add to Khata credit
        await Order.updateOne({ _id: order._id }, { $set: { "khataSnapshot.synced": true } });
        continue;
      }

      if (order.paymentMethod === "KHATA" && order.paymentStatus === "Paid" && settledAmt < principal) {
        order.paymentStatus = settledAmt > 0 ? "PartiallyPaid" : "Unpaid";
        order.khataSettledAmount = settledAmt;
      }
      const custName = (order.customerName && order.customerName !== "Walk-in Customer")
        ? order.customerName
        : (order.userId?.name || "Customer");

      let acc = await KhataAccount.findOne({ shopId, customerPhone: phone });
      if (!acc) {
        acc = await KhataAccount.create({
          shopId,
          userId: order.userId?._id || order.userId || null,
          customerPhone: phone,
          customerName: custName,
          currentBalance: 0,
          totalCreditGiven: 0,
          totalSettled: 0,
          lastTransactionAt: order.createdAt || new Date(),
        });
      }

      const prevDue = round2(acc.currentBalance);
      const isFirst = Number(acc.totalCreditGiven || 0) === 0;
      const newDue = round2(prevDue + principal);

      if (!alreadyTx && principal > 0) {
        await KhataTransaction.create({
          khataAccountId: acc._id,
          shopId,
          userId: acc.userId || order.userId?._id || null,
          customerPhone: phone,
          type: "CREDIT_BILL",
          amount: principal,
          balanceBefore: prevDue,
          balanceAfter: newDue,
          orderId: order._id,
          paymentMode: "KHATA",
          verificationStatus: "Confirmed",
          note: `Counter Bill #${shortId}`,
          createdBy: "shop",
          createdAt: order.createdAt || new Date(),
        });
        acc.currentBalance = newDue;
        acc.totalCreditGiven = round2(acc.totalCreditGiven + principal);
        if (!acc.userId && order.userId?._id) acc.userId = order.userId._id;
        if (custName && (!acc.customerName || acc.customerName === "Customer" || acc.customerName === "Valued Customer")) {
          acc.customerName = custName;
        }
        acc.lastTransactionAt = order.createdAt || new Date();
        await acc.save();
      }

      order.khataAmount = principal;
      order.khataSettledAmount = 0;
      order.khataSnapshot = {
        synced: true,
        isFirstKhata: isFirst,
        previousDue: prevDue,
        paidNow: Number(order.paidAmount || 0),
        paidVia: order.paidVia || "NONE",
        addedDue: principal,
        newTotalDue: round2(prevDue + principal),
      };
      await order.save();
    }
    await Shop.updateOne({ _id: shopId }, { $set: { khataLegacySynced: true } });
  } catch (err) {
    console.error("syncLegacyKhataOrdersForShop error:", err.message);
  }
};

// 1. Instant Walk-in Customer Lookup by Phone (10-digit Indian mobile) + Live Khata Status
app.get("/shops/:shopId/pos-customer/:phone", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const cleanPhone = cleanIndianPhone(req.params.phone);
    if (!validatePhone(cleanPhone)) {
      return res.status(400).json({ error: "Valid 10-digit mobile number required" });
    }

    await syncLegacyKhataOrdersForShop(req.params.shopId);

    const user = await User.findOne({
      $or: [
        { phone: cleanPhone },
        { "addresses.phone": cleanPhone },
      ],
    })
      .select("_id name phone coins primaryShop pincode")
      .lean();

    const orderFilter = {
      shopId: req.params.shopId,
      $or: [
        { customerPhone: cleanPhone },
        ...(user ? [{ userId: user._id }] : []),
      ],
    };

    const [pastOrders, khataAcc] = await Promise.all([
      Order.find(orderFilter)
        .select("totalAmount createdAt status orderSource")
        .sort({ createdAt: -1 })
        .limit(50)
        .lean(),
      KhataAccount.findOne({ shopId: req.params.shopId, customerPhone: cleanPhone }).lean(),
    ]);

    let pendingVerificationCount = 0;
    if (khataAcc) {
      pendingVerificationCount = await KhataTransaction.countDocuments({
        khataAccountId: khataAcc._id,
        verificationStatus: "PendingVerification",
      });
    }

    const validOrders = pastOrders.filter(o => !/cancel|reject/i.test(o.status || ""));
    const totalSpentAtShop = validOrders.reduce((sum, o) => sum + (Number(o.totalAmount) || 0), 0);
    const lastVisitAt = validOrders.length > 0 ? validOrders[0].createdAt : null;

    res.json({
      found: Boolean(user),
      user: user ? {
        _id: user._id,
        name: user.name || "",
        phone: user.phone,
        coins: Number(user.coins) || 0,
        primaryShop: user.primaryShop || null,
      } : null,
      pastOrdersCount: validOrders.length,
      totalSpentAtShop: round2(totalSpentAtShop),
      lastVisitAt,
      khata: khataAcc ? {
        hasAccount: true,
        accountId: khataAcc._id,
        customerName: khataAcc.customerName || user?.name || "",
        currentBalance: round2(khataAcc.currentBalance),
        totalCreditGiven: round2(khataAcc.totalCreditGiven),
        totalSettled: round2(khataAcc.totalSettled),
        creditLimit: round2(khataAcc.creditLimit),
        isFirstTimeKhata: round2(khataAcc.totalCreditGiven) === 0,
        pendingVerificationCount,
        lastTransactionAt: khataAcc.lastTransactionAt,
      } : {
        hasAccount: false,
        accountId: null,
        customerName: user?.name || "",
        currentBalance: 0,
        totalCreditGiven: 0,
        totalSettled: 0,
        creditLimit: 0,
        isFirstTimeKhata: true,
        pendingVerificationCount: 0,
        lastTransactionAt: null,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Create Walk-in Counter POS Bill (Cash / UPI / Full or Split Khata) + Customer Converter
// Idempotent via optional clientBillId so offline queue retries never double-bill.
app.post("/shops/:shopId/pos-bills", requireShop, async (req, res) => {
  const clientBillId = String(req.body?.clientBillId || "").trim().slice(0, 80);
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Cannot create POS bills for another shop" });
    }
    if (!req.shop.canUseCounterPos) {
      return res.status(403).json({ error: "Counter POS feature is not enabled for your shop. Ask Admin to enable it." });
    }

    if (clientBillId) {
      const existingOrder = await Order.findOne({ shopId: req.shop._id, clientBillId })
        .populate("userId", "name phone coins")
        .populate("shopId", "name phone pincode fullAddress fssai gst upiId");
      if (existingOrder) {
        const existingKhata = existingOrder.customerPhone
          ? await KhataAccount.findOne({ shopId: req.shop._id, customerPhone: existingOrder.customerPhone }).lean()
          : null;
        return res.json({
          success: true,
          duplicate: true,
          order: existingOrder,
          customer: existingOrder.userId ? {
            _id: existingOrder.userId._id,
            name: existingOrder.userId.name,
            phone: existingOrder.userId.phone,
            coins: existingOrder.userId.coins,
          } : null,
          convertedToOnlineUser: Boolean(existingOrder.convertedToOnlineUser),
          coinsEarned: Number(existingOrder.coinsEarned || 0),
          khataAccount: existingKhata || null,
          inventoryUpdates: [],
        });
      }
    }

    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
    if (rawItems.length === 0) {
      return res.status(400).json({ error: "Add at least one item to generate a bill." });
    }

    const rawMethod = String(req.body?.paymentMethod || "CASH").toUpperCase();
    const requestedMethod = ["CASH", "UPI", "KHATA"].includes(rawMethod) ? rawMethod : "CASH";

    const rawPhone = cleanIndianPhone(req.body?.customerPhone);
    const hasValidPhone = validatePhone(rawPhone);
    const cleanPhone = hasValidPhone ? rawPhone : "";
    const cleanName = String(req.body?.customerName || "").trim().slice(0, 80);
    const cashierName = String(req.body?.cashierName || "Owner").trim().slice(0, 60) || "Owner";
    const cashierId = String(req.body?.cashierId || "owner").trim().slice(0, 60) || "owner";

    // Build fast costPrice + GST lookup from shop's inventory & localBarcodeCatalog
    const costLookup = new Map();
    const invMetaLookup = new Map();
    const shopCostDoc = await Shop.findById(req.params.shopId)
      .select('gst gstBillingMode inventory.product inventory.purchasePrice inventory.gstRate inventory.hsnCode localBarcodeCatalog._id localBarcodeCatalog.purchasePrice localBarcodeCatalog.gstRate localBarcodeCatalog.hsnCode')
      .lean();
    for (const inv of (shopCostDoc?.inventory || [])) {
      if (!inv?.product) continue;
      const pidStr = String(inv.product);
      if (Number(inv.purchasePrice) > 0) {
        costLookup.set(pidStr, round2(inv.purchasePrice));
      }
      invMetaLookup.set(pidStr, { gstRate: inv.gstRate, hsnCode: inv.hsnCode });
    }
    for (const lb of (shopCostDoc?.localBarcodeCatalog || [])) {
      if (!lb?._id) continue;
      const lbStr = String(lb._id);
      if (Number(lb.purchasePrice) > 0) {
        costLookup.set(lbStr, round2(lb.purchasePrice));
      }
      invMetaLookup.set(lbStr, { gstRate: lb.gstRate, hsnCode: lb.hsnCode });
    }

    let mrpTotal = 0;
    let itemSubtotal = 0;
    let rawTotalCost = 0;
    let rawCostedRevenue = 0;
    const verifiedItems = [];

    for (const line of rawItems) {
      if (!line) continue;
      const rawQty = Number(line.qty);
      const qty = Number.isFinite(rawQty) && rawQty > 0 ? Math.max(0.01, Math.min(9999, Math.round(rawQty * 1000) / 1000)) : 1;
      const unitPrice = Math.max(0, round2(Number(line.price ?? line.sellingPrice ?? line.mrp ?? 0)));
      const unitMrp = Math.max(unitPrice, round2(Number(line.mrp ?? unitPrice)));
      const pid = line.productId && mongoose.isValidObjectId(line.productId) ? String(line.productId) : null;
      const reqCost = Number(line.costPrice ?? line.purchasePrice ?? 0);
      const resolvedCost = (Number.isFinite(reqCost) && reqCost > 0)
        ? round2(reqCost)
        : (pid && costLookup.has(pid) ? costLookup.get(pid) : 0);
      const shopMetaGst = pid ? invMetaLookup.get(pid) : (line.productId ? invMetaLookup.get(String(line.productId)) : null);
      const itemGstMeta = resolveItemGstMeta({
        itemGstRate: line.gstRate ?? shopMetaGst?.gstRate,
        itemHsnCode: line.hsnCode || shopMetaGst?.hsnCode,
        category: line.category || '',
        name: line.name || '',
      });

      mrpTotal += round2(unitMrp * qty);
      itemSubtotal += round2(unitPrice * qty);
      if (resolvedCost > 0) {
        rawTotalCost = round2(rawTotalCost + round2(resolvedCost * qty));
        rawCostedRevenue = round2(rawCostedRevenue + round2(unitPrice * qty));
      }

      verifiedItems.push({
        productId: pid || `pos_custom_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        isCustomItem: Boolean(line.isCustomItem || !pid),
        isLocalBarcodeItem: Boolean(line.isLocalBarcodeItem),
        barcode: line.barcode ? String(line.barcode).trim() : '',
        name: String(line.name || "Counter Item").trim().slice(0, 160),
        qnty: String(line.qnty || "1 unit").trim().slice(0, 40),
        emoji: String(line.emoji || "🛍️"),
        mrp: unitMrp,
        price: unitPrice,
        sellingPrice: unitPrice,
        costPrice: resolvedCost,
        gstRate: itemGstMeta.gstRate,
        hsnCode: itemGstMeta.hsnCode,
        qty,
      });
    }

    if (verifiedItems.length === 0) {
      return res.status(400).json({ error: "No valid items in bill." });
    }

    const manualDiscount = Math.max(0, Math.min(itemSubtotal, Number(req.body?.discountAmount) || 0));
    const afterManualDiscount = Math.max(0, itemSubtotal - manualDiscount);

    const coinConfig = await getCoinConfig();

    // Offline-to-Online Customer Lookup & Loyalty Coins Preview
    let customerUser = null;
    let convertedToOnlineUser = false;
    let actualCoinsUsed = 0;
    let coinDiscount = 0;
    let earnedCoins = 0;

    if (cleanPhone) {
      customerUser = await User.findOne({
        $or: [
          { phone: cleanPhone },
          { "addresses.phone": cleanPhone },
        ],
      });

      if (customerUser && !customerUser.phone) {
        try {
          customerUser.phone = cleanPhone;
          await User.updateOne({ _id: customerUser._id }, { $set: { phone: cleanPhone } });
        } catch { }
      }

      if (customerUser && req.body?.redeemCoins && Number(customerUser.coins) > 0) {
        const redeemed = computeCoinRedemption(afterManualDiscount, Number(customerUser.coins) || 0, coinConfig, req.shop);
        actualCoinsUsed = redeemed.actualCoinsUsed;
        coinDiscount = redeemed.coinDiscount;
      }
    }

    const finalTotal = Math.max(0, round2(afterManualDiscount - coinDiscount));
    const totalDiscount = round2(manualDiscount + coinDiscount);
    const totalSavings = Math.max(0, round2(mrpTotal - finalTotal));

    // Sync any legacy Khata bills first so previousDue & isFirstKhata are 100% accurate
    if (cleanPhone) {
      await syncLegacyKhataOrdersForShop(req.params.shopId);
    }

    // Resolve Split vs Full Khata payment amounts BEFORE mutating anything
    const rawPaidNow = Math.max(0, round2(Number(req.body?.paidNowAmount) || 0));
    const rawPaidVia = String(req.body?.paidNowVia || "CASH").toUpperCase();
    const paidNowViaClean = ["CASH", "UPI"].includes(rawPaidVia) ? rawPaidVia : "CASH";

    let paymentMethod = requestedMethod;
    let paidAmount = finalTotal;
    let paidVia = paymentMethod === "UPI" ? "UPI" : "CASH";
    let khataAmount = 0;

    if (requestedMethod === "KHATA") {
      if (finalTotal <= 0) {
        paymentMethod = "CASH";
        paidAmount = 0;
        paidVia = "CASH";
        khataAmount = 0;
      } else if (rawPaidNow >= finalTotal) {
        // Paid 100% or more upfront -> record as full paid bill under Cash/UPI
        paymentMethod = paidNowViaClean;
        paidAmount = finalTotal;
        paidVia = paidNowViaClean;
        khataAmount = 0;
      } else {
        khataAmount = round2(finalTotal - rawPaidNow);
        paidAmount = rawPaidNow;
        paidVia = rawPaidNow > 0 ? paidNowViaClean : "NONE";

        if (!cleanPhone) {
          return res.status(400).json({ error: "Customer's 10-digit mobile number is required to record Khata Due." });
        }
        const knownName = cleanName || (customerUser?.name && !["Valued Customer", "Customer", "Walk-in Customer"].includes(customerUser.name) ? customerUser.name : "");
        if (!knownName) {
          return res.status(400).json({ error: "Customer name is required to open/update Store Khata." });
        }
      }
    }

    // Look up existing KhataAccount (even for CASH/UPI bills so receipt reminds of pending Khata!)
    const existingKhataAcc = cleanPhone
      ? await KhataAccount.findOne({ shopId: req.shop._id, customerPhone: cleanPhone })
      : null;

    const previousDue = existingKhataAcc ? round2(existingKhataAcc.currentBalance) : 0;
    const isFirstKhata = khataAmount > 0 && (!existingKhataAcc || round2(existingKhataAcc.totalCreditGiven) === 0);
    const newTotalDue = round2(previousDue + khataAmount);

    if (cleanPhone) {
      if (!customerUser) {
        // 🎉 New Walk-in Customer! Auto-create their Online Store Account + Welcome Bonus Coins
        earnedCoins = computePosEarnedCoins(finalTotal, coinConfig, req.shop, true);
        const refCode = await generateUniqueReferralCode(cleanName || "WALK");
        customerUser = await User.create({
          name: cleanName || "Valued Customer",
          phone: cleanPhone,
          pincode: req.shop.pincode || "",
          primaryShop: req.shop._id,
          authProviders: ["pos-walkin"],
          referralCode: refCode,
          coins: earnedCoins,
        });
        convertedToOnlineUser = true;
      } else {
        earnedCoins = computePosEarnedCoins(finalTotal, coinConfig, req.shop, false);
        const netCoinDelta = earnedCoins - actualCoinsUsed;
        const userUpdates = { primaryShop: req.shop._id };
        if (cleanName && (!customerUser.name || customerUser.name === "Valued Customer" || customerUser.name === "Customer")) {
          userUpdates.name = cleanName;
        }
        customerUser = await User.findByIdAndUpdate(
          customerUser._id,
          {
            $set: userUpdates,
            ...(netCoinDelta !== 0 ? { $inc: { coins: netCoinDelta } } : {}),
          },
          { new: true }
        );
      }
    }

    // Deduct stockCount for catalog items in shop inventory & invalidate online menu cache
    const { changedInventory: inventoryUpdates, deductedEntries: posDeductedEntries } =
      await adjustShopStockForItems(req.params.shopId, verifiedItems, -1, { incrementFulfilled: true });

    let now = new Date();
    if (req.body?.clientCreatedAt) {
      const parsedClientDt = new Date(req.body.clientCreatedAt);
      const t = parsedClientDt.getTime();
      if (!Number.isNaN(t) && t <= Date.now() + 5 * 60 * 1000 && t >= Date.now() - 365 * 24 * 60 * 60 * 1000) {
        now = parsedClientDt;
      }
    }
    const orderPaymentStatus = khataAmount === 0
      ? "Paid"
      : (paidAmount > 0 ? "PartiallyPaid" : "Unpaid");

    const invoiceNumber = await allocateNextPosInvoiceNumber(req.shop._id, now);
    const discountRatio = itemSubtotal > 0 ? Math.max(0, Math.min(1, finalTotal / itemSubtotal)) : 1;
    const adjustedCostedRevenue = round2(rawCostedRevenue * discountRatio);
    const posGst = computeInclusiveGstSummary(
      verifiedItems,
      finalTotal,
      shopCostDoc?.gstBillingMode || req.shop.gstBillingMode || 'NONE',
      shopCostDoc?.gst || req.shop.gst || ''
    );

    const posOrder = await Order.create({
      orderSource: "POS",
      ...(clientBillId ? { clientBillId } : {}),
      invoiceNumber,
      cashierName,
      cashierId,
      totalCost: rawTotalCost,
      costedRevenue: adjustedCostedRevenue,
      gstSummary: posGst.gstSummary,
      userId: customerUser ? customerUser._id : null,
      shopId: req.shop._id,
      customerName: customerUser?.name || cleanName || "Walk-in Customer",
      customerPhone: cleanPhone,
      items: posGst.items,
      mrpTotal: round2(mrpTotal),
      discountAmount: totalDiscount,
      savingsAmount: totalSavings,
      totalAmount: finalTotal,
      coinsUsed: actualCoinsUsed,
      coinsEarned: earnedCoins,
      coinsAwarded: true,
      stockDeducted: posDeductedEntries.length > 0,
      stockDeductedItems: posDeductedEntries,
      convertedToOnlineUser,
      paymentMethod,
      paymentStatus: orderPaymentStatus,
      paidAmount,
      paidVia,
      khataAmount,
      khataSettledAmount: 0,
      khataSnapshot: {
        synced: true,
        isFirstKhata,
        previousDue,
        paidNow: paidAmount,
        paidVia,
        addedDue: khataAmount,
        newTotalDue,
      },
      status: "Picked Up ✅",
      statusHistory: [
        { status: "Counter POS Bill ⚡", at: now },
        { status: "Picked Up ✅", at: now },
      ],
      createdAt: now,
    });

    // Update Store Khata Ledger if khataAmount > 0
    let khataAccountDoc = existingKhataAcc;
    if (khataAmount > 0 && cleanPhone) {
      const displayCustName = cleanName || customerUser?.name || existingKhataAcc?.customerName || "Customer";
      if (!khataAccountDoc) {
        khataAccountDoc = await KhataAccount.create({
          shopId: req.shop._id,
          userId: customerUser?._id || null,
          customerPhone: cleanPhone,
          customerName: displayCustName,
          currentBalance: newTotalDue,
          totalCreditGiven: khataAmount,
          totalSettled: 0,
          lastTransactionAt: now,
        });
      } else {
        khataAccountDoc.userId = khataAccountDoc.userId || customerUser?._id || null;
        if (displayCustName && displayCustName !== "Valued Customer") {
          khataAccountDoc.customerName = displayCustName;
        }
        khataAccountDoc.currentBalance = newTotalDue;
        khataAccountDoc.totalCreditGiven = round2(khataAccountDoc.totalCreditGiven + khataAmount);
        khataAccountDoc.lastTransactionAt = now;
        await khataAccountDoc.save();
      }

      const shortId = String(posOrder._id).slice(-5).toUpperCase();
      const txNote = paidAmount > 0
        ? `Counter Bill #${shortId} (Bill ₹${finalTotal} • Paid ₹${paidAmount} ${paidVia})`
        : `Counter Bill #${shortId}`;

      await KhataTransaction.create({
        khataAccountId: khataAccountDoc._id,
        shopId: req.shop._id,
        userId: customerUser?._id || khataAccountDoc.userId || null,
        customerPhone: cleanPhone,
        type: "CREDIT_BILL",
        amount: khataAmount,
        balanceBefore: previousDue,
        balanceAfter: newTotalDue,
        orderId: posOrder._id,
        paymentMode: "KHATA",
        verificationStatus: "Confirmed",
        note: txNote,
        createdBy: "shop",
        createdAt: now,
      });

      notifyShopSSE(String(req.shop._id), "refresh_khata");
      if (customerUser?._id) {
        const title = isFirstKhata
          ? `📒 Khata Opened at ${req.shop.name}`
          : `📒 +₹${khataAmount} Added to Khata`;
        const msg = isFirstKhata
          ? `Welcome! Bill #${shortId} (₹${khataAmount} due) recorded as your first Khata entry at ${req.shop.name}. Total Due: ₹${newTotalDue}.`
          : `Bill #${shortId} added ₹${khataAmount} to your ${req.shop.name} Khata. Total Pending Due: ₹${newTotalDue}.`;
        try {
          await Notification.create({
            userId: customerUser._id,
            orderId: posOrder._id,
            type: "khata",
            title,
            message: msg,
          });
          await sendPushNotification(customerUser._id, title, msg);
        } catch (nErr) {
          console.log("Khata user push skipped:", nErr.message);
        }
        notifyUserSSE(String(customerUser._id), "refresh_khata");
        notifyUserSSE(String(customerUser._id), "refresh_orders");
      }
    }

    notifyShopSSE(String(req.shop._id), "refresh_orders");

    const populatedOrder = await Order.findById(posOrder._id)
      .populate("userId", "name phone coins")
      .populate("shopId", "name phone pincode fullAddress fssai gst upiId");

    res.json({
      success: true,
      order: populatedOrder,
      customer: customerUser ? {
        _id: customerUser._id,
        name: customerUser.name,
        phone: customerUser.phone,
        coins: customerUser.coins,
      } : null,
      convertedToOnlineUser,
      coinsEarned: earnedCoins,
      khataAccount: khataAccountDoc || null,
      inventoryUpdates,
    });
  } catch (err) {
    if (err && err.code === 11000 && clientBillId) {
      try {
        const existingOrder = await Order.findOne({ shopId: req.shop._id, clientBillId })
          .populate("userId", "name phone coins")
          .populate("shopId", "name phone pincode fullAddress fssai gst upiId");
        if (existingOrder) {
          return res.json({
            success: true,
            duplicate: true,
            order: existingOrder,
            convertedToOnlineUser: Boolean(existingOrder.convertedToOnlineUser),
            coinsEarned: Number(existingOrder.coinsEarned || 0),
            khataAccount: null,
            inventoryUpdates: [],
          });
        }
      } catch { /* fall through to 500 */ }
    }
    console.error("POST /shops/:shopId/pos-bills error:", err);
    res.status(500).json({ error: err.message || "Failed to create POS bill" });
  }
});

// 2b. Slim POS Sync Bootstrap / Delta Endpoint for Local-First IndexedDB
app.get("/shops/:shopId/pos-sync", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }

    await syncLegacyKhataOrdersForShop(req.params.shopId);

    const sinceRaw = req.query?.since ? new Date(String(req.query.since)) : null;
    const hasSince = Boolean(sinceRaw && !Number.isNaN(sinceRaw.getTime()));

    const billQuery = {
      shopId: req.params.shopId,
      orderSource: "POS",
      ...(hasSince ? { createdAt: { $gte: sinceRaw } } : {}),
    };

    const todayDateKey = getIstDateKey();

    const [shopDoc, khataAccounts, recentPosBills, todayRegister, todayKhataCollections, suppliers] = await Promise.all([
      Shop.findById(req.params.shopId)
        .select('name phone pincode fullAddress fssai gst gstBillingMode upiId inventoryMode canUseCounterPos canUseBarcodeScanner coinsRedeemEnabled coinsEarnEnabled posInvoiceConfig +ownerPosPinHash posStaff inventory.product inventory.sellingPrice inventory.purchasePrice inventory.stockCount inventory.minStockLevel inventory.expiryDate inventory.gstRate inventory.hsnCode inventory.inStock localBarcodeCatalog')
        .select('+posStaff.pinHash')
        .populate('inventory.product', 'name brand category subCategory qnty mrp emoji image barcode searchTags gstRate hsnCode')
        .lean(),
      KhataAccount.find({ shopId: req.params.shopId })
        .select('_id customerPhone customerName currentBalance totalCreditGiven totalSettled creditLimit lastTransactionAt')
        .lean(),
      Order.find(billQuery)
        .populate('userId', 'name phone coins')
        .populate('shopId', 'name phone pincode fullAddress fssai gst gstBillingMode upiId')
        .sort({ createdAt: -1 })
        .limit(hasSince ? 120 : 60)
        .lean(),
      CashRegisterSession.findOne({ shopId: req.params.shopId, dateKey: todayDateKey }).lean(),
      getTodayKhataCollectionsForShop(req.params.shopId, todayDateKey),
      Supplier.find({ shopId: req.params.shopId, isActive: { $ne: false } }).sort({ currentBalance: -1, name: 1 }).lean(),
    ]);

    if (!shopDoc) {
      return res.status(404).json({ error: "Shop not found" });
    }

    const inventory = (shopDoc.inventory || [])
      .filter(inv => inv && inv.product && inv.product._id)
      .map(inv => {
        const p = inv.product;
        const resolvedGst = resolveItemGstMeta({
          itemGstRate: inv.gstRate,
          itemHsnCode: inv.hsnCode,
          masterGstRate: p.gstRate,
          masterHsnCode: p.hsnCode,
          category: p.category || '',
          subCategory: p.subCategory || '',
          name: p.name || '',
        });
        return {
          productId: String(p._id),
          name: p.name || '',
          brand: p.brand || '',
          category: p.category || '',
          qnty: p.qnty || '',
          mrp: Number(p.mrp) || 0,
          emoji: p.emoji || '🛒',
          image: p.image || '',
          barcode: p.barcode || '',
          searchTags: Array.isArray(p.searchTags) ? p.searchTags.slice(0, 8) : [],
          sellingPrice: Number(inv.sellingPrice ?? p.mrp ?? 0),
          purchasePrice: Number(inv.purchasePrice) || 0,
          stockCount: Number(inv.stockCount) || 0,
          minStockLevel: Number(inv.minStockLevel ?? 5),
          expiryDate: inv.expiryDate || null,
          gstRate: resolvedGst.gstRate,
          hsnCode: resolvedGst.hsnCode,
          inStock: inv.inStock !== false,
        };
      });

    for (const lb of (shopDoc.localBarcodeCatalog || [])) {
      if (!lb?._id || !lb?.barcode) continue;
      const resolvedGst = resolveItemGstMeta({
        itemGstRate: lb.gstRate,
        itemHsnCode: lb.hsnCode,
        category: lb.category || '',
        name: lb.name || '',
      });
      inventory.push({
        productId: String(lb._id),
        name: lb.name || '',
        brand: lb.brand || '',
        category: lb.category || '',
        qnty: lb.qnty || '1 unit',
        mrp: Number(lb.mrp || lb.sellingPrice || 0),
        emoji: lb.emoji || '🛒',
        image: '',
        barcode: lb.barcode,
        searchTags: [],
        sellingPrice: Number(lb.sellingPrice ?? lb.mrp ?? 0),
        purchasePrice: Number(lb.purchasePrice) || 0,
        stockCount: Number(lb.stockCount) || 0,
        minStockLevel: Number(lb.minStockLevel ?? 5),
        expiryDate: lb.expiryDate || null,
        gstRate: resolvedGst.gstRate,
        hsnCode: resolvedGst.hsnCode,
        inStock: lb.inStock !== false,
        isLocalBarcodeItem: true,
      });
    }

    res.json({
      serverTime: new Date().toISOString(),
      todayDateKey,
      shopMeta: {
        _id: shopDoc._id,
        name: shopDoc.name,
        phone: shopDoc.phone,
        pincode: shopDoc.pincode,
        fullAddress: shopDoc.fullAddress,
        fssai: shopDoc.fssai,
        gst: shopDoc.gst,
        gstBillingMode: shopDoc.gstBillingMode || 'NONE',
        upiId: shopDoc.upiId,
        inventoryMode: shopDoc.inventoryMode || 'manual',
        canUseCounterPos: Boolean(shopDoc.canUseCounterPos),
        canUseBarcodeScanner: Boolean(shopDoc.canUseBarcodeScanner),
        coinsRedeemEnabled: shopDoc.coinsRedeemEnabled !== false,
        coinsEarnEnabled: shopDoc.coinsEarnEnabled !== false,
        posInvoiceConfig: shopDoc.posInvoiceConfig || { prefix: 'INV', fyCode: getIndianFyCode(), nextSeq: 1 },
        ownerPinSet: Boolean(shopDoc.ownerPosPinHash),
        ownerPosPinHash: shopDoc.ownerPosPinHash || '',
        posStaff: (shopDoc.posStaff || []).map(s => ({
          _id: String(s._id),
          name: s.name,
          role: s.role || 'CASHIER',
          pinHash: s.pinHash || '',
          hasPin: Boolean(s.pinHash),
          maxDiscountAmount: Number(s.maxDiscountAmount ?? 100),
          canEditPrice: Boolean(s.canEditPrice),
          canVoidOrReturn: Boolean(s.canVoidOrReturn),
          canViewProfit: Boolean(s.canViewProfit),
          canCloseRegister: Boolean(s.canCloseRegister),
          isActive: s.isActive !== false,
        })),
      },
      todayRegister: todayRegister || null,
      todayKhataCollections,
      suppliers,
      inventory,
      khataAccounts,
      recentPosBills,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2c. "Learn-As-You-Bill": Save an unrecognized barcode scanned at POS into shop inventory
app.post("/shops/:shopId/pos-learn-item", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const cleanBarcode = String(req.body?.barcode || "").trim();
    const cleanName = String(req.body?.name || "").trim().slice(0, 140);
    const cleanQnty = String(req.body?.qnty || "1 unit").trim().slice(0, 40);
    const cleanBrand = String(req.body?.brand || "").trim().slice(0, 80);
    const cleanCategory = String(req.body?.category || "Grocery").trim().slice(0, 60);
    const sellVal = round2(Number(req.body?.sellingPrice));
    const costRaw = Number(req.body?.purchasePrice);
    const costVal = (Number.isFinite(costRaw) && costRaw >= 0) ? round2(costRaw) : 0;
    const mrpRaw = Number(req.body?.mrp);
    const mrpVal = (Number.isFinite(mrpRaw) && mrpRaw > 0) ? Math.max(sellVal, round2(mrpRaw)) : sellVal;
    const stockVal = Math.max(0, round3(Number(req.body?.stockCount) || 0));
    const submitToAdmin = req.body?.submitToAdmin !== false;

    if (!cleanBarcode || cleanBarcode.length < 3) {
      return res.status(400).json({ error: "Valid barcode is required." });
    }
    if (!cleanName) {
      return res.status(400).json({ error: "Product name is required." });
    }
    if (!Number.isFinite(sellVal) || sellVal <= 0) {
      return res.status(400).json({ error: "Valid selling price (> ₹0) is required." });
    }

    const shop = await Shop.findById(req.params.shopId);
    if (!shop) return res.status(404).json({ error: "Shop not found." });

    // 1. Check if barcode already exists in global MasterProduct
    let masterProd = await MasterProduct.findOne({ barcode: cleanBarcode });
    let mode = 'master_linked';

    if (!masterProd && shop.canAddMasterProducts) {
      masterProd = await MasterProduct.create({
        name: cleanName,
        brand: cleanBrand,
        category: cleanCategory,
        qnty: cleanQnty,
        mrp: mrpVal,
        barcode: cleanBarcode,
        emoji: '🛒',
      });
      invalidateMasterCatalogCache();
      mode = 'master_created';
    }

    if (masterProd) {
      const pid = masterProd._id.toString();
      const idx = (shop.inventory || []).findIndex(i => i?.product && i.product.toString() === pid);
      const isStockMode = shop.inventoryMode === 'stock_count';
      const inStock = isStockMode ? (stockVal > 0 || idx === -1) : true;

      if (idx > -1) {
        shop.inventory[idx].sellingPrice = sellVal;
        if (costVal > 0 || req.body?.purchasePrice !== undefined) shop.inventory[idx].purchasePrice = costVal;
        if (req.body?.stockCount !== undefined) {
          shop.inventory[idx].stockCount = stockVal;
          if (isStockMode) shop.inventory[idx].inStock = stockVal > 0;
        }
      } else {
        shop.inventory.unshift({
          product: masterProd._id,
          sellingPrice: sellVal,
          purchasePrice: costVal,
          stockCount: stockVal,
          inStock,
          isFeatured: false,
          featuredRank: 999,
        });
      }
      shop.markModified('inventory');
      await shop.save();
      invalidateShopLeanMenuCache(req.params.shopId);

      const savedInv = shop.inventory.find(i => i?.product && i.product.toString() === pid);
      return res.json({
        success: true,
        mode,
        item: {
          productId: pid,
          name: masterProd.name,
          brand: masterProd.brand || '',
          category: masterProd.category || '',
          qnty: masterProd.qnty || '1 unit',
          mrp: Number(masterProd.mrp || mrpVal),
          emoji: masterProd.emoji || '🛒',
          image: masterProd.image || '',
          barcode: masterProd.barcode,
          sellingPrice: sellVal,
          purchasePrice: Number(savedInv?.purchasePrice || 0),
          stockCount: Number(savedInv?.stockCount || 0),
          inStock: savedInv?.inStock !== false,
          isLocalBarcodeItem: false,
        },
      });
    }

    // 2. Otherwise save into Shop's own localBarcodeCatalog (remembered immediately in POS!)
    if (!Array.isArray(shop.localBarcodeCatalog)) shop.localBarcodeCatalog = [];
    const existingIdx = shop.localBarcodeCatalog.findIndex(
      lb => String(lb?.barcode || '').trim().toLowerCase() === cleanBarcode.toLowerCase()
    );
    const isStockMode = shop.inventoryMode === 'stock_count';
    if (existingIdx > -1) {
      shop.localBarcodeCatalog[existingIdx].name = cleanName;
      shop.localBarcodeCatalog[existingIdx].brand = cleanBrand;
      shop.localBarcodeCatalog[existingIdx].category = cleanCategory;
      shop.localBarcodeCatalog[existingIdx].qnty = cleanQnty;
      shop.localBarcodeCatalog[existingIdx].mrp = mrpVal;
      shop.localBarcodeCatalog[existingIdx].sellingPrice = sellVal;
      if (costVal > 0 || req.body?.purchasePrice !== undefined) shop.localBarcodeCatalog[existingIdx].purchasePrice = costVal;
      if (req.body?.stockCount !== undefined) {
        shop.localBarcodeCatalog[existingIdx].stockCount = stockVal;
        if (isStockMode) shop.localBarcodeCatalog[existingIdx].inStock = stockVal > 0;
      }
    } else {
      shop.localBarcodeCatalog.unshift({
        barcode: cleanBarcode,
        name: cleanName,
        brand: cleanBrand,
        category: cleanCategory,
        qnty: cleanQnty,
        mrp: mrpVal,
        sellingPrice: sellVal,
        purchasePrice: costVal,
        stockCount: stockVal,
        inStock: isStockMode ? (stockVal > 0 || req.body?.stockCount === undefined) : true,
        emoji: '🛒',
      });
    }
    shop.markModified('localBarcodeCatalog');
    await shop.save();

    const savedLocal = shop.localBarcodeCatalog.find(
      lb => String(lb?.barcode || '').trim().toLowerCase() === cleanBarcode.toLowerCase()
    );

    // Optionally also forward to Admin Catalog Requests if permitted & not already pending
    if (submitToAdmin && shop.canRequestCatalogItems !== false) {
      try {
        const pendingExists = await ShopCatalogRequest.exists({
          shopId: shop._id,
          barcode: cleanBarcode,
          status: 'Pending',
        });
        if (!pendingExists) {
          await ShopCatalogRequest.create({
            shopId: shop._id,
            name: cleanName,
            brand: cleanBrand,
            category: cleanCategory,
            mrp: mrpVal,
            qnty: cleanQnty,
            barcode: cleanBarcode,
            emoji: '🛒',
            notes: 'Auto-submitted via POS Learn-As-You-Bill',
            status: 'Pending',
          });
        }
      } catch { /* non-fatal */ }
    }

    return res.json({
      success: true,
      mode: 'shop_local',
      item: {
        productId: String(savedLocal._id),
        name: savedLocal.name,
        brand: savedLocal.brand || '',
        category: savedLocal.category || '',
        qnty: savedLocal.qnty || '1 unit',
        mrp: Number(savedLocal.mrp || mrpVal),
        emoji: savedLocal.emoji || '🛒',
        image: '',
        barcode: savedLocal.barcode,
        sellingPrice: Number(savedLocal.sellingPrice || sellVal),
        purchasePrice: Number(savedLocal.purchasePrice || 0),
        stockCount: Number(savedLocal.stockCount || 0),
        inStock: savedLocal.inStock !== false,
        isLocalBarcodeItem: true,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2d. Sales Return / Void / Exchange for Counter POS Bills
app.post("/shops/:shopId/pos-bills/:orderId/return", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }

    const rawId = String(req.params.orderId || "").trim();
    const orderQuery = mongoose.isValidObjectId(rawId)
      ? { _id: rawId, shopId: req.shop._id }
      : { clientBillId: rawId, shopId: req.shop._id };

    const order = await Order.findOne(orderQuery);
    if (!order) return res.status(404).json({ error: "Bill not found." });
    if (order.orderSource !== "POS") {
      return res.status(400).json({ error: "Only Counter POS bills can use POS return." });
    }

    const clientMutationId = String(req.body?.clientMutationId || "").trim().slice(0, 80);
    if (clientMutationId && order.posReturn?.clientMutationId === clientMutationId) {
      const populatedExisting = await Order.findById(order._id)
        .populate("userId", "name phone coins")
        .populate("shopId", "name phone pincode fullAddress fssai gst upiId");
      return res.json({ success: true, duplicate: true, order: populatedExisting, inventoryUpdates: [] });
    }

    if (order.posReturn?.status === 'void' || order.posReturn?.status === 'full' || /void|cancel/i.test(order.status || '')) {
      return res.status(400).json({ error: "This bill has already been fully returned or voided." });
    }

    const returnType = String(req.body?.returnType || "partial").toLowerCase() === "void" ? "void" : "partial";
    const reqRefundMode = String(req.body?.refundMode || "CASH").toUpperCase();
    const refundMode = ["CASH", "UPI", "KHATA_ADJUST"].includes(reqRefundMode) ? reqRefundMode : "CASH";
    const reason = String(req.body?.reason || "").trim().slice(0, 160);
    const orderItems = Array.isArray(order.items) ? order.items : [];
    const prevReturnedAmt = round2(order.posReturn?.returnedAmount || 0);
    const maxRemainingRefund = Math.max(0, round2((Number(order.totalAmount) || 0) - prevReturnedAmt));

    if (maxRemainingRefund <= 0) {
      return res.status(400).json({ error: "Nothing remaining to return on this bill." });
    }

    // Track already returned qtys by productId+name
    const prevQtyMap = new Map();
    for (const ri of (order.posReturn?.returnedItems || [])) {
      const k = `${ri.productId || ''}::${ri.name || ''}`;
      prevQtyMap.set(k, round3((prevQtyMap.get(k) || 0) + (Number(ri.qty) || 0)));
    }

    const restoreStockList = [];
    const newReturnedItems = [];
    let computedRefund = 0;

    if (returnType === "void") {
      computedRefund = maxRemainingRefund;
      for (const it of orderItems) {
        const k = `${it.productId || ''}::${it.name || ''}`;
        const already = prevQtyMap.get(k) || 0;
        const origQty = Number(it.qty) || 1;
        const remQty = Math.max(0, round3(origQty - already));
        if (remQty > 0) {
          const unitPrice = round2(Number(it.price ?? it.sellingPrice ?? 0));
          restoreStockList.push({
            productId: it.productId,
            isCustomItem: it.isCustomItem,
            isCustomNote: it.isCustomNote,
            qty: remQty,
          });
          newReturnedItems.push({
            productId: String(it.productId || ''),
            name: String(it.name || 'Item'),
            qty: remQty,
            unitPrice,
            refundAmount: round2(unitPrice * remQty),
          });
        }
      }
    } else {
      const reqItems = Array.isArray(req.body?.items) ? req.body.items : [];
      if (reqItems.length === 0) {
        return res.status(400).json({ error: "Select at least one item quantity to return." });
      }
      for (const reqLine of reqItems) {
        const idx = Number.isInteger(reqLine?.rowIndex)
          ? reqLine.rowIndex
          : orderItems.findIndex(it => String(it.productId || '') === String(reqLine?.productId || ''));
        if (idx < 0 || idx >= orderItems.length) continue;

        const orig = orderItems[idx];
        const k = `${orig.productId || ''}::${orig.name || ''}`;
        const already = prevQtyMap.get(k) || 0;
        const origQty = Number(orig.qty) || 1;
        const maxQty = Math.max(0, round3(origQty - already));
        const rQty = Math.min(maxQty, Math.max(0, round3(Number(reqLine?.returnQty) || 0)));
        if (rQty <= 0) continue;

        prevQtyMap.set(k, round3(already + rQty));
        const unitPrice = round2(Number(orig.price ?? orig.sellingPrice ?? 0));
        const lineRefund = round2(unitPrice * rQty);
        computedRefund = round2(computedRefund + lineRefund);

        restoreStockList.push({
          productId: orig.productId,
          isCustomItem: orig.isCustomItem,
          isCustomNote: orig.isCustomNote,
          qty: rQty,
        });
        newReturnedItems.push({
          productId: String(orig.productId || ''),
          name: String(orig.name || 'Item'),
          qty: rQty,
          unitPrice,
          refundAmount: lineRefund,
        });
      }

      if (newReturnedItems.length === 0) {
        return res.status(400).json({ error: "No eligible item quantities selected for return." });
      }

      // Scale down proportionally if bill had discount so total returned never exceeds actual paid total
      const grossItemSubtotal = orderItems.reduce(
        (s, it) => s + round2((Number(it.price ?? it.sellingPrice ?? 0)) * (Number(it.qty) || 1)),
        0
      );
      if (grossItemSubtotal > 0 && Number(order.totalAmount || 0) < grossItemSubtotal) {
        const ratio = Number(order.totalAmount || 0) / grossItemSubtotal;
        computedRefund = round2(computedRefund * ratio);
      }
      computedRefund = Math.min(maxRemainingRefund, computedRefund);
    }

    // 1. Restore stockCount for returned catalog/local items & invalidate online menu cache
    const { changedInventory: inventoryUpdates } = await adjustShopStockForItems(
      req.shop._id,
      restoreStockList,
      +1
    );

    const now = new Date();
    const shortId = String(order._id).slice(-5).toUpperCase();
    const totalReturnedNow = round2(prevReturnedAmt + computedRefund);
    const isFullReturn = returnType === 'void' || totalReturnedNow >= round2(Number(order.totalAmount || 0) - 0.01);

    // 2. Reverse / adjust Khata if requested or if this was a Khata bill with pending debt
    let khataAccountDoc = null;
    const cleanPhone = cleanIndianPhone(order.customerPhone || order.userId?.phone);
    if ((refundMode === 'KHATA_ADJUST' || order.paymentMethod === 'KHATA') && cleanPhone && computedRefund > 0) {
      khataAccountDoc = await KhataAccount.findOne({ shopId: req.shop._id, customerPhone: cleanPhone });
      if (khataAccountDoc && round2(khataAccountDoc.currentBalance) > 0) {
        const maxKhataReversible = order.paymentMethod === 'KHATA'
          ? Math.min(
            round2(khataAccountDoc.currentBalance),
            Math.max(0, round2((Number(order.khataAmount) || 0) - (Number(order.khataSettledAmount) || 0)))
          )
          : round2(khataAccountDoc.currentBalance);
        const adjustAmt = Math.min(computedRefund, maxKhataReversible > 0 ? maxKhataReversible : round2(khataAccountDoc.currentBalance));
        if (adjustAmt > 0) {
          const prevBal = round2(khataAccountDoc.currentBalance);
          const newBal = Math.max(0, round2(prevBal - adjustAmt));
          khataAccountDoc.currentBalance = newBal;
          khataAccountDoc.totalSettled = round2(khataAccountDoc.totalSettled + adjustAmt);
          khataAccountDoc.lastTransactionAt = now;
          await khataAccountDoc.save();

          await KhataTransaction.create({
            khataAccountId: khataAccountDoc._id,
            shopId: req.shop._id,
            userId: khataAccountDoc.userId || order.userId || null,
            customerPhone: cleanPhone,
            type: 'RETURN_CREDIT',
            amount: adjustAmt,
            balanceBefore: prevBal,
            balanceAfter: newBal,
            orderId: order._id,
            paymentMode: 'KHATA',
            verificationStatus: 'Confirmed',
            note: `${returnType === 'void' ? 'Voided' : 'Returned'} Bill #${shortId}${reason ? ` (${reason})` : ''}`,
            createdBy: 'shop',
            createdAt: now,
          });
          if (order.paymentMethod === 'KHATA') {
            order.khataSettledAmount = round2((Number(order.khataSettledAmount) || 0) + adjustAmt);
            if (order.khataSettledAmount >= Number(order.khataAmount || 0)) {
              order.paymentStatus = 'Paid';
            }
          }
          notifyShopSSE(String(req.shop._id), 'refresh_khata');
          if (khataAccountDoc.userId) {
            notifyUserSSE(String(khataAccountDoc.userId), 'refresh_khata');
          }
        }
      }
    }

    // 3. Persist return metadata on Order & reverse cost/profit + GST if tracked
    if (returnType === 'void' || isFullReturn) {
      order.totalCost = 0;
      order.costedRevenue = 0;
      if (order.gstSummary?.enabled) {
        order.gstSummary.taxableAmount = 0;
        order.gstSummary.cgstAmount = 0;
        order.gstSummary.sgstAmount = 0;
        order.gstSummary.totalGstAmount = 0;
        order.gstSummary.slabs = [];
      }
    } else if (Number(order.totalAmount) > 0) {
      const remainingFraction = Math.max(0, 1 - (computedRefund / Number(order.totalAmount)));
      if (Number(order.totalCost) > 0) {
        order.totalCost = round2(Number(order.totalCost) * remainingFraction);
        order.costedRevenue = round2(Number(order.costedRevenue || 0) * remainingFraction);
      }
      if (order.gstSummary?.enabled) {
        order.gstSummary.taxableAmount = round2(Number(order.gstSummary.taxableAmount || 0) * remainingFraction);
        order.gstSummary.cgstAmount = round2(Number(order.gstSummary.cgstAmount || 0) * remainingFraction);
        order.gstSummary.sgstAmount = round2(Number(order.gstSummary.sgstAmount || 0) * remainingFraction);
        order.gstSummary.totalGstAmount = round2(order.gstSummary.cgstAmount + order.gstSummary.sgstAmount);
        if (Array.isArray(order.gstSummary.slabs)) {
          order.gstSummary.slabs = order.gstSummary.slabs.map(sl => ({
            rate: sl.rate,
            taxableAmount: round2(Number(sl.taxableAmount || 0) * remainingFraction),
            cgstAmount: round2(Number(sl.cgstAmount || 0) * remainingFraction),
            sgstAmount: round2(Number(sl.sgstAmount || 0) * remainingFraction),
            totalTax: round2(Number(sl.totalTax || 0) * remainingFraction),
          }));
        }
      }
    }

    order.posReturn = {
      status: returnType === 'void' ? 'void' : (isFullReturn ? 'full' : 'partial'),
      returnedAmount: totalReturnedNow,
      refundMode,
      reason,
      returnedAt: now,
      clientMutationId,
      returnedItems: [...(order.posReturn?.returnedItems || []), ...newReturnedItems],
    };

    if (returnType === 'void') {
      order.status = 'Voided ❌';
      order.statusHistory = [...(order.statusHistory || []), { status: `Voided ❌ (-₹${computedRefund})`, at: now }];
    } else {
      order.statusHistory = [...(order.statusHistory || []), { status: `Returned ↩️ (-₹${computedRefund})`, at: now }];
    }

    await order.save();
    notifyShopSSE(String(req.shop._id), 'refresh_orders');

    const populatedOrder = await Order.findById(order._id)
      .populate("userId", "name phone coins")
      .populate("shopId", "name phone pincode fullAddress fssai gst upiId");

    res.json({
      success: true,
      returnedNow: computedRefund,
      order: populatedOrder,
      khataAccount: khataAccountDoc,
      inventoryUpdates,
    });
  } catch (err) {
    console.error("POS bill return error:", err);
    res.status(500).json({ error: err.message || "Failed to process return" });
  }
});

// 3. Public Digital Web Receipt & Offline-to-Online Storefront Bridge (#/bill/:orderId)
app.get("/public/bill/:orderId", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.orderId)) {
      return res.status(400).json({ error: "Invalid bill link." });
    }
    const order = await Order.findById(req.params.orderId)
      .populate("shopId", "name shopImage phone fullAddress operatingHours pincode fssai gst gstBillingMode rating totalReviews isOpen acceptsPreOrders upiId")
      .populate("userId", "name phone coins primaryShop")
      .lean();

    if (!order) {
      return res.status(404).json({ error: "Bill not found." });
    }

    const custPhone = cleanIndianPhone(order.userId?.phone || order.customerPhone);
    let currentLiveKhataDue = null;
    if (validatePhone(custPhone) && order.shopId?._id) {
      const liveAcc = await KhataAccount.findOne({
        shopId: order.shopId._id,
        customerPhone: custPhone,
      }).select("currentBalance").lean();
      if (liveAcc) currentLiveKhataDue = round2(liveAcc.currentBalance);
    }

    // Hydrate product thumbnails on-the-fly so slim POS bills still show images without storing URLs per bill
    let hydratedItems = Array.isArray(order.items) ? order.items : [];
    const missingImgPids = hydratedItems
      .filter(it => it && !it.image && it.productId && mongoose.isValidObjectId(it.productId))
      .map(it => it.productId);
    if (missingImgPids.length > 0) {
      const prodImgs = await MasterProduct.find({ _id: { $in: missingImgPids } }).select('image').lean();
      const imgMap = new Map(prodImgs.map(p => [String(p._id), p.image || '']));
      hydratedItems = hydratedItems.map(it =>
        (!it.image && it.productId && imgMap.has(String(it.productId)))
          ? { ...it, image: imgMap.get(String(it.productId)) }
          : it
      );
    }

    // Sanitize internal shop costPrice before returning public bill JSON
    const publicItems = hydratedItems.map(it => {
      if (!it || typeof it !== 'object') return it;
      const { costPrice, purchasePrice, ...rest } = it;
      return rest;
    });

    res.json({
      _id: order._id,
      shortId: order.invoiceNumber || String(order._id).slice(-5).toUpperCase(),
      invoiceNumber: order.invoiceNumber || '',
      cashierName: order.cashierName || '',
      orderSource: order.orderSource || "ONLINE",
      fulfillmentType: order.fulfillmentType || "PICKUP",
      deliveryFee: round2(order.deliveryFee),
      deliveryAddress: order.fulfillmentType === "DELIVERY" && order.deliveryAddress
        ? {
          label: order.deliveryAddress.label || "",
          line1: order.deliveryAddress.line1 || "",
          line2: order.deliveryAddress.line2 || "",
          landmark: order.deliveryAddress.landmark || "",
          pincode: order.deliveryAddress.pincode || "",
          phone: order.deliveryAddress.phone || "",
        }
        : null,
      status: order.status,
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus,
      paidAmount: round2(order.paidAmount),
      paidVia: order.paidVia || "NONE",
      khataAmount: round2(order.khataAmount),
      khataSettledAmount: round2(order.khataSettledAmount),
      khataSnapshot: order.khataSnapshot || null,
      currentLiveKhataDue,
      customerName: order.userId?.name || order.customerName || "Valued Customer",
      customerPhone: order.userId?.phone || order.customerPhone || "",
      customerCoinsBalance: Number(order.userId?.coins || 0),
      items: publicItems,
      mrpTotal: round2(order.mrpTotal),
      discountAmount: round2(order.discountAmount),
      savingsAmount: round2(order.savingsAmount),
      totalAmount: round2(order.totalAmount),
      gstSummary: order.gstSummary || null,
      coinsUsed: Number(order.coinsUsed || 0),
      coinsEarned: Number(order.coinsEarned || 0),
      convertedToOnlineUser: Boolean(order.convertedToOnlineUser),
      createdAt: order.createdAt,
      shop: order.shopId || null,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// 📒 STORE KHATA BOOK (UDHAAR / CREDIT LEDGER) ROUTES — SHOPKEEPER + CUSTOMER
// ============================================================================

// 📒 Self-healing ledger reconciler:
// 1. Cleans up bogus historical transactions created from pre-November test orders
// 2. Fixes double-counted settlements
// 3. Enforces mathematically continuous running balance on transactions and syncs KhataAccount
const reconcileKhataAccountLedger = async (accountDoc, shopId) => {
  if (!accountDoc) return null;
  const aid = accountDoc._id;
  const targetShopId = shopId || accountDoc.shopId?._id || accountDoc.shopId;

  // 1. Delete any transactions created from pre-November orders or with balanceBefore=0 and balanceAfter=0
  await KhataTransaction.deleteMany({
    khataAccountId: aid,
    $or: [
      { createdAt: { $lt: KHATA_LAUNCH_DATE } },
      { type: "CREDIT_BILL", balanceBefore: 0, balanceAfter: 0 }
    ]
  });

  // 2. Fetch legitimate transactions chronologically
  const txs = await KhataTransaction.find({ khataAccountId: aid })
    .sort({ createdAt: 1 })
    .lean();

  let runningBal = 0;
  let totalCredit = 0;
  let totalSettled = 0;

  for (const t of txs) {
    if (t.verificationStatus === 'Rejected') continue;
    const isCredit = t.type === 'CREDIT_BILL' || t.type === 'MANUAL_CREDIT';
    const amt = round2(Number(t.amount) || 0);
    const bBefore = runningBal;
    if (isCredit) {
      totalCredit = round2(totalCredit + amt);
      runningBal = round2(runningBal + amt);
    } else {
      totalSettled = round2(totalSettled + amt);
      runningBal = Math.max(0, round2(runningBal - amt));
    }

    if (round2(t.balanceBefore) !== bBefore || round2(t.balanceAfter) !== runningBal) {
      await KhataTransaction.updateOne(
        { _id: t._id },
        { $set: { balanceBefore: bBefore, balanceAfter: runningBal } }
      );
      t.balanceBefore = bBefore;
      t.balanceAfter = runningBal;
    }
  }

  // 3. Reconcile KhataAccount totals
  accountDoc.currentBalance = runningBal;
  accountDoc.totalCreditGiven = totalCredit;
  accountDoc.totalSettled = totalSettled;

  await KhataAccount.updateOne(
    { _id: aid },
    {
      $set: {
        currentBalance: runningBal,
        totalCreditGiven: totalCredit,
        totalSettled: totalSettled,
      }
    }
  );

  return accountDoc;
};

// Shopkeeper: List all Khata accounts, summary KPIs & pending UPI verifications
app.get("/shops/:shopId/khata", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }

    await syncLegacyKhataOrdersForShop(req.params.shopId);

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const [accounts, pendingApprovals, todayTxns] = await Promise.all([
      KhataAccount.find({ shopId: req.params.shopId })
        .populate("userId", "name phone coins")
        .sort({ currentBalance: -1, lastTransactionAt: -1 })
        .lean(),
      KhataTransaction.find({
        shopId: req.params.shopId,
        verificationStatus: "PendingVerification",
      })
        .populate("khataAccountId", "customerName customerPhone currentBalance")
        .sort({ createdAt: -1 })
        .lean(),
      KhataTransaction.find({
        shopId: req.params.shopId,
        verificationStatus: "Confirmed",
        createdAt: { $gte: startOfToday },
      }).lean(),
    ]);

    const pendingCountMap = new Map();
    for (const tx of pendingApprovals) {
      const aid = String(tx.khataAccountId?._id || tx.khataAccountId || "");
      if (aid) pendingCountMap.set(aid, (pendingCountMap.get(aid) || 0) + 1);
    }

    let totalReceivable = 0;
    let activeCustomersCount = 0;
    let settledCustomersCount = 0;
    let overLimitCount = 0;

    const enrichedAccounts = accounts.map(acc => {
      const bal = round2(acc.currentBalance);
      const limit = round2(acc.creditLimit);
      if (bal > 0) {
        totalReceivable += bal;
        activeCustomersCount += 1;
      } else {
        settledCustomersCount += 1;
      }
      if (limit > 0 && bal > limit) overLimitCount += 1;
      return {
        ...acc,
        currentBalance: bal,
        totalCreditGiven: round2(acc.totalCreditGiven),
        totalSettled: round2(acc.totalSettled),
        creditLimit: limit,
        pendingVerificationCount: pendingCountMap.get(String(acc._id)) || 0,
      };
    });

    // Sort: pending UPI approvals first, then highest balance, then latest activity
    enrichedAccounts.sort((a, b) => {
      if ((b.pendingVerificationCount || 0) !== (a.pendingVerificationCount || 0)) {
        return (b.pendingVerificationCount || 0) - (a.pendingVerificationCount || 0);
      }
      if ((a.currentBalance > 0) !== (b.currentBalance > 0)) {
        return b.currentBalance > 0 ? 1 : -1;
      }
      return new Date(b.lastTransactionAt || b.updatedAt) - new Date(a.lastTransactionAt || a.updatedAt);
    });

    let todayCreditGiven = 0;
    let todayCashCollected = 0;
    let todayUpiCollected = 0;
    for (const tx of todayTxns) {
      const amt = round2(tx.amount);
      if (tx.type === "CREDIT_BILL" || tx.type === "MANUAL_CREDIT") todayCreditGiven += amt;
      else if (tx.type === "PAYMENT_CASH") todayCashCollected += amt;
      else if (tx.type === "PAYMENT_UPI") todayUpiCollected += amt;
    }

    const formattedPending = pendingApprovals.map(tx => ({
      _id: tx._id,
      accountId: tx.khataAccountId?._id || tx.khataAccountId,
      customerName: tx.khataAccountId?.customerName || "Customer",
      customerPhone: tx.khataAccountId?.customerPhone || tx.customerPhone,
      currentBalance: round2(tx.khataAccountId?.currentBalance || 0),
      amount: round2(tx.amount),
      utrOrRef: tx.utrOrRef || "",
      note: tx.note || "",
      createdAt: tx.createdAt,
    }));

    res.json({
      summary: {
        totalReceivable: round2(totalReceivable),
        activeCustomersCount,
        settledCustomersCount,
        totalCustomersCount: enrichedAccounts.length,
        overLimitCount,
        pendingVerificationCount: formattedPending.length,
        todayCreditGiven: round2(todayCreditGiven),
        todayCollected: round2(todayCashCollected + todayUpiCollected),
        todayCashCollected: round2(todayCashCollected),
        todayUpiCollected: round2(todayUpiCollected),
      },
      pendingApprovals: formattedPending,
      accounts: enrichedAccounts,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Shopkeeper: Full Khata passbook for one customer
app.get("/shops/:shopId/khata/:accountId", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    if (!mongoose.isValidObjectId(req.params.accountId)) {
      return res.status(400).json({ error: "Invalid Khata account ID" });
    }
    const account = await KhataAccount.findOne({
      _id: req.params.accountId,
      shopId: req.params.shopId,
    }).populate("userId", "name phone coins").lean();

    if (!account) return res.status(404).json({ error: "Khata account not found" });

    await reconcileKhataAccountLedger(account, req.params.shopId);

    const transactions = await KhataTransaction.find({
      khataAccountId: account._id,
      shopId: req.params.shopId,
    })
      .populate("orderId", "_id items totalAmount paidAmount paidVia khataAmount khataSettledAmount paymentStatus khataSnapshot orderSource createdAt customerName customerPhone")
      .sort({ createdAt: -1 })
      .limit(120)
      .lean();

    res.json({ account, transactions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Shopkeeper: Collect / record a Cash or UPI Khata payment ("Jama")
// Idempotent via optional clientMutationId for offline queue retries.
app.post("/shops/:shopId/khata/record-payment", requireShop, async (req, res) => {
  const clientMutationId = String(req.body?.clientMutationId || "").trim().slice(0, 80);
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }

    if (clientMutationId) {
      const existingTx = await KhataTransaction.findOne({ shopId: req.shop._id, clientMutationId }).lean();
      if (existingTx) {
        const existingAcc = await KhataAccount.findById(existingTx.khataAccountId).lean();
        return res.json({ success: true, duplicate: true, account: existingAcc, transaction: existingTx });
      }
    }

    const { accountId, phone, amount, mode = "CASH", note = "" } = req.body || {};
    const payAmt = round2(Number(amount));
    if (!Number.isFinite(payAmt) || payAmt <= 0) {
      return res.status(400).json({ error: "Enter a valid payment amount greater than ₹0." });
    }
    const payMode = String(mode).toUpperCase() === "UPI" ? "UPI" : "CASH";

    let account = null;
    if (accountId && mongoose.isValidObjectId(accountId)) {
      account = await KhataAccount.findOne({ _id: accountId, shopId: req.shop._id });
    } else if (phone) {
      const cp = cleanIndianPhone(phone);
      if (validatePhone(cp)) {
        account = await KhataAccount.findOne({ shopId: req.shop._id, customerPhone: cp });
      }
    }

    if (!account) return res.status(404).json({ error: "Khata account not found." });

    const prevBal = round2(account.currentBalance);
    if (prevBal <= 0) {
      return res.status(400).json({ error: "This customer's Khata balance is already ₹0 (All Clear)." });
    }
    if (payAmt > prevBal + 0.01) {
      return res.status(400).json({ error: `Payment (₹${payAmt}) exceeds pending Khata balance (₹${prevBal}).` });
    }

    const effectivePay = Math.min(prevBal, payAmt);
    const newBal = Math.max(0, round2(prevBal - effectivePay));
    const now = new Date();

    account.currentBalance = newBal;
    account.totalSettled = round2(account.totalSettled + effectivePay);
    account.lastTransactionAt = now;
    await account.save();

    const tx = await KhataTransaction.create({
      khataAccountId: account._id,
      shopId: req.shop._id,
      userId: account.userId || null,
      customerPhone: account.customerPhone,
      type: payMode === "UPI" ? "PAYMENT_UPI" : "PAYMENT_CASH",
      amount: effectivePay,
      balanceBefore: prevBal,
      balanceAfter: newBal,
      paymentMode: payMode,
      verificationStatus: "Confirmed",
      note: String(note || "").trim().slice(0, 160) || `Khata Payment Received (${payMode})`,
      createdBy: "shop",
      ...(clientMutationId ? { clientMutationId } : {}),
      createdAt: now,
    });

    await settleKhataOrdersFIFO(req.shop._id, account.customerPhone, account.userId, effectivePay);

    notifyShopSSE(String(req.shop._id), "refresh_khata");
    notifyShopSSE(String(req.shop._id), "refresh_orders");

    if (account.userId) {
      const title = newBal === 0
        ? `🎉 All Khata Dues Cleared at ${req.shop.name}!`
        : `✅ Khata Payment of ₹${effectivePay} Received`;
      const msg = newBal === 0
        ? `${req.shop.name} recorded your ₹${effectivePay} ${payMode} payment. Your Khata balance is now ₹0.`
        : `${req.shop.name} recorded your ₹${effectivePay} ${payMode} payment. Remaining Khata Due: ₹${newBal}.`;
      try {
        await Notification.create({
          userId: account.userId,
          type: "khata",
          title,
          message: msg,
        });
        await sendPushNotification(account.userId, title, msg);
      } catch (e) { console.log("Khata payment push skipped:", e.message); }
      notifyUserSSE(String(account.userId), "refresh_khata");
      notifyUserSSE(String(account.userId), "refresh_orders");
    }

    res.json({ success: true, account, transaction: tx });
  } catch (err) {
    if (err && err.code === 11000 && clientMutationId) {
      try {
        const existingTx = await KhataTransaction.findOne({ shopId: req.shop._id, clientMutationId }).lean();
        if (existingTx) {
          const existingAcc = await KhataAccount.findById(existingTx.khataAccountId).lean();
          return res.json({ success: true, duplicate: true, account: existingAcc, transaction: existingTx });
        }
      } catch { /* fall through */ }
    }
    res.status(500).json({ error: err.message });
  }
});

// Shopkeeper: Add manual credit / opening balance directly from Khata Book
app.post("/shops/:shopId/khata/manual-credit", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }

    const cleanPhone = cleanIndianPhone(req.body?.phone);
    const cleanName = String(req.body?.customerName || "").trim().slice(0, 80);
    const amt = round2(Number(req.body?.amount));
    const creditLimit = req.body?.creditLimit !== undefined ? Math.max(0, round2(Number(req.body.creditLimit))) : undefined;
    const note = String(req.body?.note || "").trim().slice(0, 200);

    if (!validatePhone(cleanPhone)) {
      return res.status(400).json({ error: "Valid 10-digit Indian mobile number required." });
    }
    if (!Number.isFinite(amt) || amt <= 0) {
      return res.status(400).json({ error: "Enter a valid credit amount greater than ₹0." });
    }

    await syncLegacyKhataOrdersForShop(req.shop._id);

    let customerUser = await User.findOne({ phone: cleanPhone });
    let account = await KhataAccount.findOne({ shopId: req.shop._id, customerPhone: cleanPhone });

    if (!account && !cleanName && !customerUser?.name) {
      return res.status(400).json({ error: "Customer name is required to open a new Khata account." });
    }

    if (!customerUser) {
      const refCode = await generateUniqueReferralCode(cleanName || "KHAT");
      customerUser = await User.create({
        name: cleanName || "Customer",
        phone: cleanPhone,
        pincode: req.shop.pincode || "",
        primaryShop: req.shop._id,
        authProviders: ["pos-walkin"],
        referralCode: refCode,
        coins: 10,
      });
    }

    const now = new Date();
    const prevBal = account ? round2(account.currentBalance) : 0;
    const isFirstKhata = !account || round2(account.totalCreditGiven) === 0;
    const newBal = round2(prevBal + amt);
    const finalName = cleanName || account?.customerName || customerUser?.name || "Customer";

    if (!account) {
      account = await KhataAccount.create({
        shopId: req.shop._id,
        userId: customerUser._id,
        customerPhone: cleanPhone,
        customerName: finalName,
        currentBalance: newBal,
        totalCreditGiven: amt,
        totalSettled: 0,
        creditLimit: creditLimit || 0,
        lastTransactionAt: now,
      });
    } else {
      account.userId = account.userId || customerUser._id;
      if (cleanName) account.customerName = cleanName;
      if (creditLimit !== undefined) account.creditLimit = creditLimit;
      account.currentBalance = newBal;
      account.totalCreditGiven = round2(account.totalCreditGiven + amt);
      account.lastTransactionAt = now;
      await account.save();
    }

    const tx = await KhataTransaction.create({
      khataAccountId: account._id,
      shopId: req.shop._id,
      userId: customerUser._id,
      customerPhone: cleanPhone,
      type: "MANUAL_CREDIT",
      amount: amt,
      balanceBefore: prevBal,
      balanceAfter: newBal,
      paymentMode: "KHATA",
      verificationStatus: "Confirmed",
      note: note || (isFirstKhata ? "Opening Khata Entry" : "Manual Khata Credit"),
      createdBy: "shop",
      createdAt: now,
    });

    notifyShopSSE(String(req.shop._id), "refresh_khata");
    const title = isFirstKhata
      ? `📒 Store Khata Opened at ${req.shop.name}`
      : `📒 +₹${amt} Added to Store Khata`;
    const msg = `${req.shop.name} added ₹${amt} (${tx.note}) to your Khata. Total Pending Due: ₹${newBal}.`;
    try {
      await Notification.create({ userId: customerUser._id, type: "khata", title, message: msg });
      await sendPushNotification(customerUser._id, title, msg);
    } catch (e) { console.log("Manual khata push skipped:", e.message); }
    notifyUserSSE(String(customerUser._id), "refresh_khata");

    res.json({ success: true, account, transaction: tx });
  } catch (err) {
    if (err && err.code === 11000 && clientMutationId) {
      try {
        const existingTx = await KhataTransaction.findOne({ shopId: req.shop._id, clientMutationId }).lean();
        if (existingTx) {
          const existingAcc = await KhataAccount.findById(existingTx.khataAccountId).lean();
          return res.json({ success: true, duplicate: true, account: existingAcc, transaction: existingTx });
        }
      } catch { /* fall through */ }
    }
    res.status(500).json({ error: err.message });
  }
});

// Shopkeeper: Approve or reject a customer's claimed UPI Khata payment
app.post("/shops/:shopId/khata/transactions/:txId/verify", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    if (!mongoose.isValidObjectId(req.params.txId)) {
      return res.status(400).json({ error: "Invalid transaction ID" });
    }

    const action = String(req.body?.action || "approve").toLowerCase();
    const tx = await KhataTransaction.findOne({
      _id: req.params.txId,
      shopId: req.shop._id,
    });
    if (!tx) return res.status(404).json({ error: "Transaction not found" });
    if (tx.verificationStatus !== "PendingVerification") {
      return res.status(400).json({ error: `Transaction already ${tx.verificationStatus}` });
    }

    const account = await KhataAccount.findOne({ _id: tx.khataAccountId, shopId: req.shop._id });
    if (!account) return res.status(404).json({ error: "Khata account not found" });

    if (action === "approve") {
      const prevBal = round2(account.currentBalance);
      const deductAmt = Math.min(prevBal, round2(tx.amount));
      const newBal = Math.max(0, round2(prevBal - deductAmt));

      account.currentBalance = newBal;
      account.totalSettled = round2(account.totalSettled + deductAmt);
      account.lastTransactionAt = new Date();
      await account.save();

      tx.verificationStatus = "Confirmed";
      tx.balanceBefore = prevBal;
      tx.balanceAfter = newBal;
      await tx.save();

      await settleKhataOrdersFIFO(req.shop._id, account.customerPhone, account.userId, deductAmt);

      notifyShopSSE(String(req.shop._id), "refresh_khata");
      notifyShopSSE(String(req.shop._id), "refresh_orders");

      if (account.userId) {
        const title = newBal === 0
          ? `🎉 Khata Cleared! Payment Confirmed`
          : `✅ UPI Khata Payment Confirmed`;
        const msg = `${req.shop.name} confirmed your ₹${deductAmt} UPI payment. Remaining Khata Due: ₹${newBal}.`;
        try {
          await Notification.create({ userId: account.userId, type: "khata", title, message: msg });
          await sendPushNotification(account.userId, title, msg);
        } catch (e) { console.log("Verify approve push skipped:", e.message); }
        notifyUserSSE(String(account.userId), "refresh_khata");
        notifyUserSSE(String(account.userId), "refresh_orders");
      }

      return res.json({ success: true, account, transaction: tx });
    }

    // Reject path
    const reason = String(req.body?.rejectReason || "").trim().slice(0, 120);
    tx.verificationStatus = "Rejected";
    if (reason) tx.note = `${tx.note ? `${tx.note} • ` : ""}Rejected: ${reason}`;
    await tx.save();

    notifyShopSSE(String(req.shop._id), "refresh_khata");
    if (account.userId) {
      const title = `⚠️ Khata UPI Payment Not Verified`;
      const msg = `${req.shop.name} could not verify your ₹${tx.amount} UPI claim${reason ? ` (${reason})` : ""}. Please contact the store.`;
      try {
        await Notification.create({ userId: account.userId, type: "khata", title, message: msg });
        await sendPushNotification(account.userId, title, msg);
      } catch (e) { console.log("Verify reject push skipped:", e.message); }
      notifyUserSSE(String(account.userId), "refresh_khata");
    }

    res.json({ success: true, account, transaction: tx });
  } catch (err) {
    if (err && err.code === 11000 && clientMutationId) {
      try {
        const existingTx = await KhataTransaction.findOne({ shopId: req.shop._id, clientMutationId }).lean();
        if (existingTx) {
          const existingAcc = await KhataAccount.findById(existingTx.khataAccountId).lean();
          return res.json({ success: true, duplicate: true, account: existingAcc, transaction: existingTx });
        }
      } catch { /* fall through */ }
    }
    res.status(500).json({ error: err.message });
  }
});

// Shopkeeper: Update Khata credit limit, customer name, notes, or reminder timestamp
app.patch("/shops/:shopId/khata/:accountId", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    if (!mongoose.isValidObjectId(req.params.accountId)) {
      return res.status(400).json({ error: "Invalid Khata account ID" });
    }

    const updates = {};
    if (req.body?.creditLimit !== undefined) {
      updates.creditLimit = Math.max(0, round2(Number(req.body.creditLimit)));
    }
    if (req.body?.notes !== undefined) {
      updates.notes = String(req.body.notes).trim().slice(0, 300);
    }
    if (req.body?.customerName !== undefined && String(req.body.customerName).trim()) {
      updates.customerName = String(req.body.customerName).trim().slice(0, 80);
    }
    if (req.body?.markReminderSent) {
      updates.lastReminderAt = new Date();
    }

    const account = await KhataAccount.findOneAndUpdate(
      { _id: req.params.accountId, shopId: req.shop._id },
      { $set: updates },
      { new: true }
    );
    if (!account) return res.status(404).json({ error: "Khata account not found" });

    notifyShopSSE(String(req.shop._id), "refresh_khata");
    res.json({ success: true, account });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Helper to collect all verified candidate phone numbers for a user account
// (from direct user.phone, saved addresses, and past order history)
const resolveUserCandidatePhones = async (user) => {
  const candidatePhones = new Set();
  const directPhone = cleanIndianPhone(user?.phone);
  if (validatePhone(directPhone)) candidatePhones.add(directPhone);

  if (Array.isArray(user?.addresses)) {
    for (const a of user.addresses) {
      const ap = cleanIndianPhone(a?.phone);
      if (validatePhone(ap)) candidatePhones.add(ap);
    }
  }

  if (user?._id) {
    try {
      const [orderPhones, deliveryPhones] = await Promise.all([
        Order.distinct("customerPhone", { userId: user._id }),
        Order.distinct("deliveryAddress.phone", { userId: user._id }),
      ]);
      for (const op of orderPhones) {
        const cop = cleanIndianPhone(op);
        if (validatePhone(cop)) candidatePhones.add(cop);
      }
      for (const dp of deliveryPhones) {
        const cdp = cleanIndianPhone(dp);
        if (validatePhone(cdp)) candidatePhones.add(cdp);
      }
    } catch { }
  }

  // Also check if any order was placed with this user's name
  if (candidatePhones.size === 0 && user?.name && !["Customer", "Valued Customer", "Walk-in Customer"].includes(user.name)) {
    try {
      const namedPhones = await Order.distinct("customerPhone", { customerName: user.name });
      for (const np of namedPhones) {
        const cnp = cleanIndianPhone(np);
        if (validatePhone(cnp)) candidatePhones.add(cnp);
      }
    } catch { }
  }

  return Array.from(candidatePhones);
};

// Customer: Check all Store Khata accounts (only shown in app if hasAnyKhata === true)
app.get("/users/:userId/khata", requireUser, async (req, res) => {
  try {
    if (req.user._id.toString() !== req.params.userId) {
      return res.status(403).json({ error: "Not your Khata accounts" });
    }

    const phoneList = await resolveUserCandidatePhones(req.user);

    // Build exhaustive set of all phone format variants (e.g. "9876543210", "+919876543210", "91...", "0...")
    const phoneVariants = new Set();
    for (const p of phoneList) {
      const c = cleanIndianPhone(p);
      if (c) {
        phoneVariants.add(c);
        phoneVariants.add(`+91${c}`);
        phoneVariants.add(`91${c}`);
        phoneVariants.add(`0${c}`);
      }
    }
    const phoneVariantsList = Array.from(phoneVariants);

    // If user document has no phone set yet, auto-attach the best verified candidate phone
    if (!req.user.phone && phoneList.length > 0) {
      const bestPhone = phoneList[0];
      const conflict = await User.findOne({ phone: bestPhone, _id: { $ne: req.user._id } });
      if (!conflict) {
        await User.updateOne({ _id: req.user._id }, { $set: { phone: bestPhone } });
        req.user.phone = bestPhone;
      }
    }

    // Auto-merge any walk-in POS stubs created for these phones into this authenticated account
    if (phoneVariantsList.length > 0) {
      const stubUsers = await User.find({
        phone: { $in: phoneVariantsList },
        _id: { $ne: req.user._id },
        authProviders: { $in: ["pos-walkin"] },
        firebaseUid: null,
      }).select("_id");

      if (stubUsers.length > 0) {
        const stubIds = stubUsers.map(s => s._id);
        await Order.updateMany({ userId: { $in: stubIds } }, { $set: { userId: req.user._id } });
        await KhataAccount.updateMany({ userId: { $in: stubIds } }, { $set: { userId: req.user._id } });
        await KhataTransaction.updateMany({ userId: { $in: stubIds } }, { $set: { userId: req.user._id } });
        await User.deleteMany({ _id: { $in: stubIds } });
      }

      // Link any KhataAccount or KhataTransaction matching phoneVariantsList to req.user._id
      await KhataAccount.updateMany(
        { customerPhone: { $in: phoneVariantsList }, $or: [{ userId: null }, { userId: { $ne: req.user._id } }] },
        { $set: { userId: req.user._id } }
      );
      await KhataTransaction.updateMany(
        { customerPhone: { $in: phoneVariantsList }, $or: [{ userId: null }, { userId: { $ne: req.user._id } }] },
        { $set: { userId: req.user._id } }
      );
    }

    // ⚡ SELF-HEALING RECONCILER: Find legitimate Khata orders created on or after launch date
    const khataOrderFilter = {
      $and: [
        {
          $or: [
            { paymentMethod: "KHATA" },
            { khataAmount: { $gt: 0 } },
          ],
        },
        { createdAt: { $gte: KHATA_LAUNCH_DATE } },
        {
          $or: [
            { userId: req.user._id },
            ...(phoneVariantsList.length > 0 ? [{ customerPhone: { $in: phoneVariantsList } }] : []),
          ],
        },
      ],
      status: { $not: /cancel|reject/i },
    };

    const userKhataOrders = await Order.find(khataOrderFilter).sort({ createdAt: 1 }).lean();

    if (userKhataOrders.length > 0) {
      const shopOrdersMap = new Map();
      for (const ord of userKhataOrders) {
        if (!ord.shopId) continue;
        const sid = String(ord.shopId);
        if (!shopOrdersMap.has(sid)) shopOrdersMap.set(sid, []);
        shopOrdersMap.get(sid).push(ord);
      }

      for (const [sid, orders] of shopOrdersMap.entries()) {
        const primaryPhone = phoneList[0] || (orders[0].customerPhone ? cleanIndianPhone(orders[0].customerPhone) : "");
        const custName = req.user.name || orders[0].customerName || "Customer";

        let acc = await KhataAccount.findOne({
          shopId: sid,
          $or: [
            { userId: req.user._id },
            ...(phoneVariantsList.length > 0 ? [{ customerPhone: { $in: phoneVariantsList } }] : []),
          ],
        });

        if (!acc) {
          acc = await KhataAccount.create({
            shopId: sid,
            userId: req.user._id,
            customerPhone: primaryPhone,
            customerName: custName,
            currentBalance: 0,
            totalCreditGiven: 0,
            totalSettled: 0,
            lastTransactionAt: orders[orders.length - 1].createdAt || new Date(),
          });
        } else {
          let updated = false;
          if (!acc.userId || String(acc.userId) !== String(req.user._id)) {
            acc.userId = req.user._id;
            updated = true;
          }
          if (custName && (!acc.customerName || acc.customerName === "Customer" || acc.customerName === "Valued Customer")) {
            acc.customerName = custName;
            updated = true;
          }
          if (updated) await acc.save();
        }

        // Ensure each legitimate order has a corresponding CREDIT_BILL transaction
        for (const ord of orders) {
          const shortId = String(ord._id).slice(-5).toUpperCase();
          const principal = round2(Number(ord.khataAmount) > 0 ? ord.khataAmount : ord.totalAmount);
          const settledSoFar = round2(Number(ord.khataSettledAmount) || 0);

          // Heal any Khata order that was mistakenly marked 'Paid' while its settled amount is 0
          if (ord.paymentMethod === "KHATA" && ord.paymentStatus === "Paid" && settledSoFar < principal) {
            await Order.updateOne(
              { _id: ord._id },
              { $set: { paymentStatus: settledSoFar > 0 ? "PartiallyPaid" : "Unpaid", khataAmount: principal, khataSettledAmount: settledSoFar } }
            );
          }

          const txExists = await KhataTransaction.exists({ orderId: ord._id });
          if (!txExists && principal > 0) {
            await KhataTransaction.create({
              khataAccountId: acc._id,
              shopId: sid,
              userId: req.user._id,
              customerPhone: primaryPhone || ord.customerPhone,
              type: "CREDIT_BILL",
              amount: principal,
              balanceBefore: 0,
              balanceAfter: principal,
              orderId: ord._id,
              paymentMode: "KHATA",
              verificationStatus: "Confirmed",
              note: ord.orderSource === "ONLINE" ? `Online Order #${shortId} (Billed to Khata)` : `Counter Bill #${shortId}`,
              createdBy: "shop",
              createdAt: ord.createdAt || new Date(),
            });
          }
        }

        // Reconcile mathematical running balance & totals cleanly
        await reconcileKhataAccountLedger(acc, sid);
      }
    }

    const orFilter = [{ userId: req.user._id }];
    if (phoneVariantsList.length > 0) {
      orFilter.push({ customerPhone: { $in: phoneVariantsList } });
    }

    let accounts = await KhataAccount.find({ $or: orFilter })
      .populate("shopId", "name phone shopImage fullAddress pincode upiId gst isOpen operatingHours")
      .sort({ currentBalance: -1, lastTransactionAt: -1 })
      .lean();

    // Bind any phone-matched KhataAccount/Transaction missing userId
    const unlinkedIds = accounts.filter(a => !a.userId || String(a.userId) !== String(req.user._id)).map(a => a._id);
    if (unlinkedIds.length > 0) {
      await KhataAccount.updateMany({ _id: { $in: unlinkedIds } }, { $set: { userId: req.user._id } });
      await KhataTransaction.updateMany({ khataAccountId: { $in: unlinkedIds }, userId: { $ne: req.user._id } }, { $set: { userId: req.user._id } });
    }

    const accountIds = accounts.map(a => a._id);
    const pendingTxns = accountIds.length > 0
      ? await KhataTransaction.find({
        khataAccountId: { $in: accountIds },
        verificationStatus: "PendingVerification",
      }).select("khataAccountId amount").lean()
      : [];

    const pendingByAccount = new Map();
    for (const tx of pendingTxns) {
      const aid = String(tx.khataAccountId);
      pendingByAccount.set(aid, (pendingByAccount.get(aid) || 0) + 1);
    }

    let totalPendingAcrossShops = 0;
    let activeShopsCount = 0;
    const enriched = accounts.map(a => {
      const bal = round2(a.currentBalance);
      if (bal > 0) {
        totalPendingAcrossShops += bal;
        activeShopsCount += 1;
      }
      return {
        ...a,
        currentBalance: bal,
        totalCreditGiven: round2(a.totalCreditGiven),
        totalSettled: round2(a.totalSettled),
        creditLimit: round2(a.creditLimit),
        pendingVerificationCount: pendingByAccount.get(String(a._id)) || 0,
      };
    });

    let hasAnyKhata = enriched.length > 0;
    if (!hasAnyKhata) {
      const hasKhataOrder = await Order.exists({
        $and: [
          {
            $or: [
              { paymentMethod: "KHATA" },
              { khataAmount: { $gt: 0 } },
            ],
          },
          {
            $or: [
              { userId: req.user._id },
              ...(phoneVariantsList.length > 0 ? [{ customerPhone: { $in: phoneVariantsList } }] : []),
            ],
          },
        ],
      });
      if (hasKhataOrder) hasAnyKhata = true;
    }

    res.json({
      hasAnyKhata,
      totalPendingAcrossShops: round2(totalPendingAcrossShops),
      activeShopsCount,
      pendingVerificationCount: pendingTxns.length,
      accounts: enriched,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Customer: Full Passbook for one Store Khata account
app.get("/users/:userId/khata/:accountId", requireUser, async (req, res) => {
  try {
    if (req.user._id.toString() !== req.params.userId) {
      return res.status(403).json({ error: "Not your Khata account" });
    }
    if (!mongoose.isValidObjectId(req.params.accountId)) {
      return res.status(400).json({ error: "Invalid Khata account ID" });
    }

    const phoneList = await resolveUserCandidatePhones(req.user);
    const phoneVariants = new Set();
    for (const p of phoneList) {
      const c = cleanIndianPhone(p);
      if (c) {
        phoneVariants.add(c);
        phoneVariants.add(`+91${c}`);
        phoneVariants.add(`91${c}`);
        phoneVariants.add(`0${c}`);
      }
    }
    const phoneVariantsList = Array.from(phoneVariants);

    const account = await KhataAccount.findById(req.params.accountId)
      .populate("shopId", "name phone shopImage fullAddress pincode upiId gst isOpen operatingHours")
      .lean();

    if (!account) return res.status(404).json({ error: "Khata account not found" });

    const ownsById = account.userId && String(account.userId) === String(req.user._id);
    const ownsByPhone = phoneVariantsList.includes(account.customerPhone) || phoneVariantsList.includes(cleanIndianPhone(account.customerPhone));
    if (!ownsById && !ownsByPhone) {
      return res.status(403).json({ error: "Not your Khata account" });
    }

    if (!ownsById && ownsByPhone) {
      await KhataAccount.updateOne({ _id: account._id }, { $set: { userId: req.user._id } });
      await KhataTransaction.updateMany({ khataAccountId: account._id, userId: { $ne: req.user._id } }, { $set: { userId: req.user._id } });
    }

    await reconcileKhataAccountLedger(account);

    const transactions = await KhataTransaction.find({ khataAccountId: account._id })
      .populate("orderId", "_id items totalAmount paidAmount paidVia khataAmount khataSettledAmount paymentStatus khataSnapshot orderSource createdAt customerName customerPhone")
      .sort({ createdAt: -1 })
      .limit(120)
      .lean();

    res.json({ account, transactions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Customer: Notify Shopkeeper after paying Khata due via UPI App
app.post("/users/:userId/khata/:accountId/claim-upi-payment", requireUser, async (req, res) => {
  try {
    if (req.user._id.toString() !== req.params.userId) {
      return res.status(403).json({ error: "Not your Khata account" });
    }
    if (!mongoose.isValidObjectId(req.params.accountId)) {
      return res.status(400).json({ error: "Invalid Khata account ID" });
    }

    const account = await KhataAccount.findById(req.params.accountId).populate("shopId", "name");
    if (!account) return res.status(404).json({ error: "Khata account not found" });

    const phoneList = await resolveUserCandidatePhones(req.user);
    const phoneVariants = new Set();
    for (const p of phoneList) {
      const c = cleanIndianPhone(p);
      if (c) {
        phoneVariants.add(c);
        phoneVariants.add(`+91${c}`);
        phoneVariants.add(`91${c}`);
        phoneVariants.add(`0${c}`);
      }
    }
    const phoneVariantsList = Array.from(phoneVariants);

    const ownsById = account.userId && String(account.userId) === String(req.user._id);
    const ownsByPhone = phoneVariantsList.includes(account.customerPhone) || phoneVariantsList.includes(cleanIndianPhone(account.customerPhone));
    if (!ownsById && !ownsByPhone) {
      return res.status(403).json({ error: "Not your Khata account" });
    }

    if (!ownsById && ownsByPhone) {
      account.userId = req.user._id;
      await account.save();
    }

    if (!ownsById && ownsByPhone) {
      account.userId = req.user._id;
      await account.save();
    }

    const currentBal = round2(account.currentBalance);
    if (currentBal <= 0) {
      return res.status(400).json({ error: "Your Khata balance is already settled (₹0)." });
    }

    const payAmt = round2(Number(req.body?.amount));
    if (!Number.isFinite(payAmt) || payAmt <= 0) {
      return res.status(400).json({ error: "Enter a valid UPI payment amount." });
    }
    if (payAmt > currentBal + 0.01) {
      return res.status(400).json({ error: `Amount (₹${payAmt}) cannot exceed pending Khata balance (₹${currentBal}).` });
    }

    const twoMinsAgo = new Date(Date.now() - 2 * 60 * 1000);
    const dupClaim = await KhataTransaction.findOne({
      khataAccountId: account._id,
      verificationStatus: "PendingVerification",
      amount: payAmt,
      createdAt: { $gte: twoMinsAgo },
    });
    if (dupClaim) {
      return res.status(409).json({ error: "Your UPI payment alert was already sent and is awaiting shopkeeper confirmation." });
    }

    const utrOrRef = String(req.body?.utrOrRef || "").trim().slice(0, 60);
    const note = String(req.body?.note || "Paid via UPI App").trim().slice(0, 160);
    const shopObjId = account.shopId?._id || account.shopId;

    const tx = await KhataTransaction.create({
      khataAccountId: account._id,
      shopId: shopObjId,
      userId: req.user._id,
      customerPhone: account.customerPhone,
      type: "PAYMENT_UPI",
      amount: payAmt,
      balanceBefore: currentBal,
      balanceAfter: currentBal, // balance updates once shopkeeper confirms receipt
      paymentMode: "UPI",
      verificationStatus: "PendingVerification",
      utrOrRef,
      note: utrOrRef ? `${note} (UTR: ${utrOrRef})` : note,
      createdBy: "user",
      createdAt: new Date(),
    });

    const shopTitle = `💸 Khata UPI Payment Claim: ₹${payAmt}`;
    const shopMsg = `${req.user.name || account.customerName} (${account.customerPhone}) notified ₹${payAmt} UPI payment towards ₹${currentBal} Khata Due. Tap Khata Book to verify!`;
    try {
      await Notification.create({
        shopId: shopObjId,
        type: "khata",
        title: shopTitle,
        message: shopMsg,
      });
      await sendPushNotification(shopObjId, shopTitle, shopMsg);
    } catch (e) { console.log("Shop khata claim push skipped:", e.message); }

    notifyShopSSE(String(shopObjId), "refresh_khata");
    notifyUserSSE(String(req.user._id), "refresh_khata");

    res.json({ success: true, transaction: tx });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// 📒 ONLINE ORDER KHATA BILLING WORKFLOW (Shopkeeper Request <-> Customer Approve)
// ============================================================================

// 1. Shopkeeper sends Khata billing request to customer at counter pickup
app.post("/orders/:id/khata-request", requireShop, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid order ID" });
    }
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found" });

    if (order.shopId.toString() !== req.shop._id.toString()) {
      return res.status(403).json({ error: "Not your order" });
    }
    if (order.status?.includes('✅') || order.status?.includes('❌')) {
      return res.status(400).json({ error: "Order is already closed." });
    }
    if (order.fulfillmentType !== 'DELIVERY' || !order.deliveryOtp) {
      return res.status(400).json({ error: "This order does not use delivery OTP handover." });
    }

    if (order.status?.includes('❌') || order.status?.includes('Cancelled')) {
      return res.status(400).json({ error: "Cannot bill a cancelled order to Khata." });
    }

    if (order.fulfillmentType === 'DELIVERY') {
      return res.status(400).json({ error: "Khata billing is only available for Store Pickup orders, not Home Delivery." });
    }

    const statusLower = String(order.status || "").toLowerCase();
    const isReadyOrArrived = statusLower.includes("ready") || statusLower.includes("collect") || statusLower.includes("arrived") || Boolean(order.customerArrivedAt);
    if (!isReadyOrArrived) {
      return res.status(400).json({ error: "Order must be marked as 'Ready to Collect' before requesting Khata billing." });
    }

    if (order.paymentStatus === 'Paid' && order.paymentMethod !== 'KHATA') {
      return res.status(400).json({ error: "This order is already marked as Paid." });
    }

    if (order.khataRequest?.status === 'accepted') {
      return res.status(400).json({ error: "This order has already been accepted and billed to Khata." });
    }

    const amt = round2(order.totalAmount || 0);
    if (amt <= 0) {
      return res.status(400).json({ error: "Invalid order amount for Khata billing." });
    }

    const now = new Date();
    order.khataRequest = {
      status: 'pending',
      amount: amt,
      requestedAt: now,
      respondedAt: null,
    };
    await order.save();

    const shortId = order._id.toString().slice(-5).toUpperCase();
    const shopName = req.shop.name || "Shop";
    const title = `📒 Khata Request from ${shopName} (#${shortId})`;
    const msg = `${shopName} requested to bill ₹${amt} for Order #${shortId} to your Khata Book. Tap to approve or decline.`;

    // Real-time SSE to customer and shop dashboard
    if (order.userId) {
      notifyUserSSE(String(order.userId), 'refresh_orders');
      try {
        await Notification.create({
          userId: order.userId,
          orderId: order._id,
          type: 'khata',
          title,
          message: msg,
        });
        await sendPushNotification(order.userId, title, msg);
      } catch (e) {
        console.log('Khata request user push skipped:', e.message);
      }
    }
    notifyShopSSE(String(order.shopId), 'refresh_orders');

    res.json({ success: true, order });
  } catch (err) {
    console.error("khata-request error:", err);
    res.status(500).json({ error: err.message });
  }
});

// 2. Shopkeeper cancels pending Khata billing request
app.post("/orders/:id/khata-cancel", requireShop, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid order ID" });
    }
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found" });

    if (order.shopId.toString() !== req.shop._id.toString()) {
      return res.status(403).json({ error: "Not your order" });
    }
    if (order.status?.includes('✅') || order.status?.includes('❌')) {
      return res.status(400).json({ error: "Order is already closed." });
    }
    if (order.fulfillmentType !== 'DELIVERY' || !order.deliveryOtp) {
      return res.status(400).json({ error: "This order does not use delivery OTP handover." });
    }

    if (order.khataRequest?.status !== 'pending') {
      return res.status(400).json({ error: "No pending Khata request to cancel." });
    }

    order.khataRequest.status = 'cancelled';
    order.khataRequest.respondedAt = new Date();
    await order.save();

    if (order.userId) {
      notifyUserSSE(String(order.userId), 'refresh_orders');
    }
    notifyShopSSE(String(order.shopId), 'refresh_orders');

    res.json({ success: true, order });
  } catch (err) {
    console.error("khata-cancel error:", err);
    res.status(500).json({ error: err.message });
  }
});

// 3. Customer responds (accept / decline) to Khata billing request
app.post("/orders/:id/khata-respond", requireUser, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid order ID" });
    }
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found" });

    const orderUserId = (order.userId?._id || order.userId)?.toString();
    if (orderUserId !== req.user._id.toString()) {
      return res.status(403).json({ error: "Not your order" });
    }

    if (order.khataRequest?.status !== 'pending') {
      return res.status(400).json({ error: `Khata request is not pending (status: ${order.khataRequest?.status || 'none'}).` });
    }

    const action = String(req.body?.action || '').toLowerCase();
    const shortId = order._id.toString().slice(-5).toUpperCase();
    const now = new Date();

    if (action === 'decline') {
      order.khataRequest.status = 'declined';
      order.khataRequest.respondedAt = now;
      if (!order.statusHistory) order.statusHistory = [];
      order.statusHistory.push({ status: 'Khata Declined ❌', at: now });
      await order.save();

      notifyShopSSE(String(order.shopId), 'refresh_orders');
      notifyUserSSE(String(req.user._id), 'refresh_orders');

      const custName = req.user.name || "Customer";
      const shopTitle = `❌ Khata Request Declined (#${shortId})`;
      const shopMsg = `${custName} declined billing Order #${shortId} to Khata. Please collect via Cash or UPI at counter.`;
      try {
        await Notification.create({
          shopId: order.shopId,
          orderId: order._id,
          type: 'order',
          title: shopTitle,
          message: shopMsg,
        });
        await sendPushNotification(order.shopId, shopTitle, shopMsg);
      } catch (e) {
        console.log('Khata decline notification skipped:', e.message);
      }

      return res.json({ success: true, status: 'declined', order });
    }

    if (action === 'accept') {
      const customerUser = await User.findById(req.user._id);
      let rawPhone = customerUser?.phone || order.customerPhone || '';
      if (!rawPhone) {
        const candidates = await resolveUserCandidatePhones(req.user);
        if (candidates.length > 0) rawPhone = candidates[0];
      }
      const cleanPhone = cleanIndianPhone(rawPhone);

      if (!cleanPhone || cleanPhone.length < 10) {
        return res.status(400).json({ error: "A valid 10-digit mobile number on your profile is required to use Khata." });
      }

      if (!customerUser.phone) {
        customerUser.phone = cleanPhone;
        await customerUser.save();
      }
      if (!order.customerPhone) {
        order.customerPhone = cleanPhone;
      }

      const amt = round2(order.totalAmount || order.khataRequest?.amount || 0);
      if (amt <= 0) {
        return res.status(400).json({ error: "Invalid order amount for Khata." });
      }

      // Check or create KhataAccount for this shop & customer phone
      let account = await KhataAccount.findOne({ shopId: order.shopId, customerPhone: cleanPhone });
      const prevBal = account ? round2(account.currentBalance) : 0;
      const isFirstKhata = !account || round2(account.totalCreditGiven) === 0;
      const newBal = round2(prevBal + amt);
      const custName = req.user.name || order.customerName || account?.customerName || "Customer";

      if (!account) {
        account = await KhataAccount.create({
          shopId: order.shopId,
          userId: req.user._id,
          customerPhone: cleanPhone,
          customerName: custName,
          currentBalance: newBal,
          totalCreditGiven: amt,
          totalSettled: 0,
          creditLimit: 0,
          lastTransactionAt: now,
        });
      } else {
        account.userId = req.user._id;
        if (custName && custName !== "Customer") account.customerName = custName;
        account.currentBalance = newBal;
        account.totalCreditGiven = round2(account.totalCreditGiven + amt);
        account.lastTransactionAt = now;
        await account.save();
      }

      // Record KhataTransaction
      const tx = await KhataTransaction.create({
        khataAccountId: account._id,
        shopId: order.shopId,
        userId: req.user._id,
        customerPhone: cleanPhone,
        type: 'CREDIT_BILL',
        amount: amt,
        balanceBefore: prevBal,
        balanceAfter: newBal,
        orderId: order._id,
        paymentMode: 'KHATA',
        verificationStatus: 'Confirmed',
        note: `Online Order #${shortId} (Billed to Khata)`,
        createdBy: 'shop',
        createdAt: now,
      });

      // Update Order
      order.paymentMethod = 'KHATA';
      order.paymentStatus = 'Unpaid';
      order.paidAmount = 0;
      order.paidVia = 'NONE';
      order.khataAmount = amt;
      order.khataSettledAmount = 0;
      order.khataSnapshot = {
        synced: true,
        isFirstKhata,
        previousDue: prevBal,
        paidNow: 0,
        paidVia: 'NONE',
        addedDue: amt,
        newTotalDue: newBal,
      };
      order.khataRequest.status = 'accepted';
      order.khataRequest.respondedAt = now;
      if (!order.statusHistory) order.statusHistory = [];
      order.statusHistory.push({ status: 'Billed to Khata 📒', at: now });
      await order.save();

      // Soundbox announcement (non-blocking)
      try {
        notifySoundbox({
          shopId: String(order.shopId),
          amount: amt,
          orderId: `ORD-${shortId}`,
          paymentMethod: 'KHATA',
        });
      } catch (e) {
        console.log('Khata soundbox notification skipped:', e.message);
      }

      // Live SSE updates
      notifyShopSSE(String(order.shopId), 'refresh_orders');
      notifyShopSSE(String(order.shopId), 'refresh_khata');
      notifyUserSSE(String(req.user._id), 'refresh_orders');
      notifyUserSSE(String(req.user._id), 'refresh_khata');

      // Push notification to shopkeeper
      const shopTitle = `Khata Approved! (#${shortId}) ✅`;
      const shopMsg = `${custName} approved adding ₹${amt} to Khata. Current total balance: ₹${newBal}.`;
      try {
        await Notification.create({
          shopId: order.shopId,
          orderId: order._id,
          type: 'order',
          title: shopTitle,
          message: shopMsg,
        });
        await sendPushNotification(order.shopId, shopTitle, shopMsg);
      } catch (e) {
        console.log('Khata accept push notification skipped:', e.message);
      }

      return res.json({ success: true, status: 'accepted', order, account, transaction: tx });
    }

    return res.status(400).json({ error: "Invalid action. Use 'accept' or 'decline'." });
  } catch (err) {
    console.error("khata-respond error:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/shops/:shopId/combos", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Cannot edit another shop's combos" });
    }
    const { name, emoji, productIds, comboPrice } = req.body;
    if (!name || !productIds || !Array.isArray(productIds) || productIds.length === 0) {
      return res.status(400).json({ error: "Combo name and at least one product required." });
    }
    await Shop.updateOne(
      { _id: req.params.shopId },
      { $push: { combos: { name, emoji, productIds, comboPrice: Number(comboPrice) || 0, isActive: true } } }
    );
    // ⚡ FIX #5 — slim inventory response (combos are included)
    res.json(await getPopulatedInventory(req.params.shopId));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put("/shops/:shopId/combos/:comboId", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Cannot edit another shop's combos" });
    }
    const { name, emoji, productIds, comboPrice, isActive } = req.body;
    if (!name || !productIds || !Array.isArray(productIds) || productIds.length === 0) {
      return res.status(400).json({ error: "Combo name and at least one product required." });
    }
    const comboObjectId = mongoose.Types.ObjectId.isValid(req.params.comboId)
      ? new mongoose.Types.ObjectId(req.params.comboId)
      : req.params.comboId;

    const updateFields = {
      "combos.$.name": name,
      "combos.$.emoji": emoji || '🎁',
      "combos.$.productIds": productIds,
      "combos.$.comboPrice": Number(comboPrice) || 0,
    };
    if (isActive !== undefined) {
      updateFields["combos.$.isActive"] = Boolean(isActive);
    }
    await Shop.updateOne(
      { _id: req.params.shopId, "combos._id": comboObjectId },
      { $set: updateFields }
    );
    // ⚡ FIX #5 — slim inventory response (combos included)
    res.json(await getPopulatedInventory(req.params.shopId));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.patch("/shops/:shopId/combos/:comboId/toggle", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Cannot edit another shop's combos" });
    }
    const shop = await Shop.findById(req.params.shopId);
    if (!shop) return res.status(404).json({ error: "Shop not found" });
    const combo = (shop.combos || []).find(c => c._id.toString() === req.params.comboId);
    if (!combo) return res.status(404).json({ error: "Combo not found" });

    const newActive = combo.isActive === false ? true : false;
    const comboObjectId = mongoose.Types.ObjectId.isValid(req.params.comboId)
      ? new mongoose.Types.ObjectId(req.params.comboId)
      : req.params.comboId;

    await Shop.updateOne(
      { _id: req.params.shopId, "combos._id": comboObjectId },
      { $set: { "combos.$.isActive": newActive } }
    );
    // ⚡ FIX #5 — slim inventory response (combos included)
    res.json(await getPopulatedInventory(req.params.shopId));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete("/shops/:shopId/combos/:comboId", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Cannot edit another shop's combos" });
    }
    const comboObjectId = mongoose.Types.ObjectId.isValid(req.params.comboId)
      ? new mongoose.Types.ObjectId(req.params.comboId)
      : req.params.comboId;

    await Shop.updateOne(
      { _id: req.params.shopId },
      { $pull: { combos: { _id: comboObjectId } } }
    );
    // ⚡ FIX #5 — slim inventory response (combos included)
    res.json(await getPopulatedInventory(req.params.shopId));
  } catch (err) { res.status(500).json({ error: err.message }); }
});
// Admin can edit a broader set of fields than the shop itself can — e.g.
// rotating a password or correcting the shop's phone number. Password resets
// are bcrypt-hashed inline so admin-set passwords land in the same shape as
// shop-set ones.
const SHOP_ADMIN_WRITABLE = [
  'name', 'ownerName', 'fullAddress', 'operatingHours', 'shopImage', 'phone',
  'password', 'pincode', 'serviceablePincodes', 'isOpen', 'isAcceptingOrders',
  'fssai', 'gst', 'panNumber', 'upiId', 'inventoryMode', 'canAddMasterProducts',
  'canUseBarcodeScanner', 'canReassignBarcode', 'canUseCounterPos', 'canUseCombos',
  'canRequestCatalogItems', 'canEditMrp', 'canUseDeliveryStaff',
  'coinsRedeemEnabled', 'coinsEarnEnabled',
  'deliveryEnabledByAdmin', 'deliveryActive', 'deliveryMinOrder', 'deliveryFee',
  'deliveryMaxDistanceKm', 'deliveryEstimatedMins',
];
app.patch("/shops/:id/admin-edit", requireAdmin, async (req, res) => {
  try {
    const updateData = pickFields(req.body || {}, SHOP_ADMIN_WRITABLE);
    if (updateData.password !== undefined) {
      if (String(updateData.password).trim() === '') {
        delete updateData.password;
      } else {
        if (!validatePassword(updateData.password)) {
          return res.status(400).json({ error: "Password must be at least 6 characters." });
        }
        updateData.password = await bcrypt.hash(String(updateData.password), 10);
      }
    }
    const updatedShop = await Shop.findByIdAndUpdate(req.params.id, updateData, { new: true });
    invalidateShopLeanMenuCache(req.params.id);
    res.json(updatedShop);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Upload / replace shop photo. Cloudinary holds the file; the Shop doc stores the URL.
app.post("/shops/:id/upload-image", requireShop, upload.single('shopImage'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No image." });
  try {
    if (req.shop._id.toString() !== req.params.id) {
      return res.status(403).json({ error: "Cannot upload to another shop" });
    }
    const shop = await Shop.findById(req.params.id);
    if (!shop) return res.status(404).json({ error: "Shop not found." });
    const result = await cloudinary.uploader.upload(req.file.path, {
      folder: 'packitout_shops',
      transformation: [{ width: 1200, height: 1200, crop: 'limit', quality: 'auto:good' }],
    });
    shop.shopImage = result.secure_url;
    await shop.save();
    const populated = await getPopulatedShop(shop._id);
    res.json(populated);
  } catch (err) {
    console.error("Shop image upload failed:", err);
    res.status(500).json({ error: "Upload failed." });
  } finally {
    safeUnlink(req.file?.path);
  }
});

// Shop edits its own profile. Narrower whitelist than admin-edit — phone,
// password, serviceablePincodes etc. need admin intervention.
const SHOP_SELF_WRITABLE = [
  'name', 'ownerName', 'fullAddress', 'operatingHours', 'shopImage',
  'isOpen', 'acceptsPreOrders', 'isAcceptingOrders', 'fssai', 'gst', 'gstBillingMode', 'panNumber', 'upiId',
  'inventoryMode',
  'deliveryActive', 'deliveryMinOrder', 'deliveryFee',
  'deliveryMaxDistanceKm', 'deliveryEstimatedMins',
];
app.patch("/shops/:id", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.id) {
      return res.status(403).json({ error: "Cannot modify another shop's profile" });
    }
    const updateData = pickFields(req.body || {}, SHOP_SELF_WRITABLE);
    if (updateData.deliveryActive === true && !req.shop.deliveryEnabledByAdmin) {
      return res.status(403).json({ error: "Home delivery permission is not yet enabled by Admin. Please contact Admin at 8546075545." });
    }
    await Shop.findByIdAndUpdate(req.params.id, updateData);
    // ⚡ FIX #4 — Return slim shop (no inventory populate) so toggling open/close
    // or saving a profile field is instant instead of re-joining 500+ products.
    res.json(await getSlimShop(req.params.id));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post("/master-products/upload-image", async (req, res, next) => {
  const adminToken = req.headers['x-admin-token'];
  if (adminToken && process.env.ADMIN_TOKEN && adminToken === process.env.ADMIN_TOKEN) {
    req.isAdmin = true; return next();
  }
  return requireShop(req, res, next);
}, upload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No image provided." });
  try {
    if (!req.isAdmin && !req.shop?.canAddMasterProducts && req.shop?.canRequestCatalogItems === false) {
      return res.status(403).json({ error: "Permission denied." });
    }
    const result = await cloudinary.uploader.upload(req.file.path, {
      folder: 'packitout_products',
      transformation: [{ width: 800, height: 800, crop: 'limit', quality: 'auto:good' }],
    });
    res.json({ url: result.secure_url });
  } catch (err) {
    console.error("Product image upload failed:", err);
    res.status(500).json({ error: "Upload failed." });
  } finally {
    safeUnlink(req.file?.path);
  }
});

// --- PRODUCT REQUESTS ---
app.post("/product-requests", requireUser, async (req, res) => {
  try {
    const { productName, brand, shopId } = req.body;
    if (!productName) return res.status(400).json({ error: "Product name is required" });
    const requestData = {
      userId: req.user._id,
      pincode: req.user.pincode,
      productName,
      brand: brand || "",
      status: "Pending"
    };
    if (shopId) requestData.shopId = shopId;
    const pr = await ProductRequest.create(requestData);
    res.json({ success: true, request: pr });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/shops/:shopId/product-requests", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Unauthorized" });
    }
    const reqs = await ProductRequest.find({ shopId: req.params.shopId }).populate('userId', 'name phone').sort({ createdAt: -1 });
    res.json(reqs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/admin/product-requests", requireAdmin, async (req, res) => {
  try {
    const reqs = await ProductRequest.find().populate('userId', 'name phone').populate('shopId', 'name').sort({ createdAt: -1 });
    res.json(reqs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- SHOP-SUBMITTED CATALOG & BARCODE REQUESTS ---
app.post("/shops/:shopId/catalog-requests", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Unauthorized" });
    }
    if (req.shop.canRequestCatalogItems === false) {
      return res.status(403).json({ error: "Submitting items to Admin is disabled for your shop." });
    }
    const name = String(req.body?.name || "").trim();
    const brand = String(req.body?.brand || "").trim();
    const category = String(req.body?.category || "").trim();
    const subCategory = String(req.body?.subCategory || "").trim();
    const qnty = String(req.body?.qnty || "").trim();
    const barcode = String(req.body?.barcode || "").trim();
    const emoji = String(req.body?.emoji || "").trim();
    const image = String(req.body?.image || "").trim();
    const notes = String(req.body?.notes || "").trim();
    const mrpVal = Number(req.body?.mrp);

    if (!name) return res.status(400).json({ error: "Product name is required." });
    if (!Number.isFinite(mrpVal) || mrpVal <= 0) return res.status(400).json({ error: "Valid MRP is required." });

    if (barcode) {
      const existingMaster = await MasterProduct.findOne({ barcode })
        .select(SHOP_PRODUCT_POPULATE_SELECT)
        .lean();
      if (existingMaster) {
        return res.status(409).json({
          error: `Barcode ${barcode} already exists in Master Catalog (${existingMaster.name}).`,
          existingProduct: existingMaster,
        });
      }
      const existingPending = await ShopCatalogRequest.findOne({
        shopId: req.params.shopId,
        barcode,
        status: 'Pending',
      }).lean();
      if (existingPending) {
        return res.status(409).json({
          error: `You already submitted a pending request for barcode ${barcode} (${existingPending.name}).`,
        });
      }
    }

    const doc = await ShopCatalogRequest.create({
      shopId: req.params.shopId,
      name,
      brand,
      category,
      subCategory,
      mrp: mrpVal,
      qnty,
      barcode,
      emoji,
      image,
      notes,
      status: 'Pending',
    });

    res.json({ success: true, request: doc });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/shops/:shopId/catalog-requests", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Unauthorized" });
    }
    const list = await ShopCatalogRequest.find({ shopId: req.params.shopId })
      .populate('createdMasterProductId', 'name brand mrp qnty barcode image emoji')
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    res.json(list);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/admin/catalog-requests", requireAdmin, async (req, res) => {
  try {
    const list = await ShopCatalogRequest.find()
      .populate('shopId', 'name phone pincode')
      .populate('createdMasterProductId', 'name brand mrp qnty barcode image emoji')
      .sort({ createdAt: -1 })
      .limit(300)
      .lean();
    res.json(list);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/admin/catalog-requests/:id/approve", requireAdmin, async (req, res) => {
  try {
    const reqDoc = await ShopCatalogRequest.findById(req.params.id);
    if (!reqDoc) return res.status(404).json({ error: "Request not found." });
    if (reqDoc.status === 'Approved') {
      return res.status(400).json({ error: "This request has already been approved." });
    }

    const body = req.body || {};
    const name = String(body.name !== undefined ? body.name : reqDoc.name).trim();
    const brand = String(body.brand !== undefined ? body.brand : reqDoc.brand).trim();
    const category = String(body.category !== undefined ? body.category : reqDoc.category).trim();
    const subCategory = String(body.subCategory !== undefined ? body.subCategory : reqDoc.subCategory).trim();
    const qnty = String(body.qnty !== undefined ? body.qnty : reqDoc.qnty).trim();
    const barcode = String(body.barcode !== undefined ? body.barcode : reqDoc.barcode).trim();
    const emoji = String(body.emoji !== undefined ? body.emoji : reqDoc.emoji).trim();
    const image = String(body.image !== undefined ? body.image : reqDoc.image).trim();
    const mrpVal = Number(body.mrp !== undefined ? body.mrp : reqDoc.mrp);
    const searchTags = normaliseSearchTags(body.searchTags) || [];
    const extraCategories = normaliseExtraList(body.extraCategories) || [];
    const extraSubCategories = normaliseExtraList(body.extraSubCategories) || [];
    const replaceExistingBarcode = body.replaceExistingBarcode === true;

    if (!name) return res.status(400).json({ error: "Product name is required." });
    if (!Number.isFinite(mrpVal) || mrpVal <= 0) return res.status(400).json({ error: "Valid MRP is required." });

    if (barcode) {
      const existing = await findBarcodeConflict(barcode);
      if (existing) {
        if (!replaceExistingBarcode) {
          return res.status(409).json({
            error: `Barcode "${barcode}" already belongs to "${existing.name}" in Master Catalog.`,
            existingProduct: existing,
          });
        }
        await clearBarcodeFromOtherProducts(barcode);
      }
    }

    const created = new MasterProduct({
      name,
      brand,
      category,
      subCategory,
      extraCategories,
      extraSubCategories,
      mrp: mrpVal,
      qnty,
      barcode,
      emoji,
      image,
      searchTags,
    });
    await created.save();
    invalidateMasterCatalogCache();
    if (replaceExistingBarcode) invalidateShopLeanMenuCache();

    reqDoc.name = name;
    reqDoc.brand = brand;
    reqDoc.category = category;
    reqDoc.subCategory = subCategory;
    reqDoc.mrp = mrpVal;
    reqDoc.qnty = qnty;
    reqDoc.barcode = barcode;
    reqDoc.emoji = emoji;
    reqDoc.image = image;
    reqDoc.status = 'Approved';
    reqDoc.rejectionReason = '';
    reqDoc.createdMasterProductId = created._id;
    reqDoc.reviewedAt = new Date();
    await reqDoc.save();

    res.json({ success: true, request: reqDoc, product: created });
  } catch (err) {
    return sendBarcodeErrorOr500(res, err, req.body?.barcode);
  }
});

app.post("/admin/catalog-requests/:id/reject", requireAdmin, async (req, res) => {
  try {
    const reqDoc = await ShopCatalogRequest.findById(req.params.id);
    if (!reqDoc) return res.status(404).json({ error: "Request not found." });
    if (reqDoc.status === 'Approved') {
      return res.status(400).json({ error: "Cannot reject an already approved request." });
    }
    reqDoc.status = 'Rejected';
    reqDoc.rejectionReason = String(req.body?.reason || "").trim();
    reqDoc.reviewedAt = new Date();
    await reqDoc.save();
    res.json({ success: true, request: reqDoc });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- MASTER PRODUCTS ---

// Whitelist of fields the admin can write into a MasterProduct. Anything else
// in the body is ignored — prevents callers from sneaking in fields not in the
// schema or overwriting computed/ref-only fields.
const MASTER_PRODUCT_WRITABLE = [
  'name', 'brand', 'category', 'mrp', 'qnty', 'emoji', 'image', 'searchTags',
  'description', 'ingredients', 'manufacturer', 'manufactureraddress',
  'energy', 'protein', 'carbs', 'sugar', 'fat', 'isVeg', 'itemGroupId',
  'barcode', 'originalPosName', 'section', 'subCategory', 'extraCategories', 'extraSubCategories', 'gstRate', 'hsnCode', 'isActive',
  'relatedProducts', 'substitutes',
];
// In-memory cache for the full unfiltered master catalog (invalidated on any create/edit/delete/barcode-link)
let masterCatalogCache = { data: null, expiresAt: 0, inFlight: null };
let _masterCache = { data: null, searchDocs: null, at: 0, inFlight: null };
const invalidateMasterCatalogCache = () => {
  masterCatalogCache.data = null;
  masterCatalogCache.expiresAt = 0;
  _masterCache = { data: null, searchDocs: null, at: 0, inFlight: null };
};

// pickFields / normaliseSearchTags are hoisted near the top of the file so
// they're available for POST /orders, which runs before this section.
app.post("/master-products", async (req, res, next) => {
  const adminToken = req.headers['x-admin-token'];
  if (adminToken && process.env.ADMIN_TOKEN && adminToken === process.env.ADMIN_TOKEN) {
    req.isAdmin = true;
    return next();
  }
  return requireShop(req, res, next);
}, async (req, res) => {
  try {
    if (!req.isAdmin && !req.shop?.canAddMasterProducts) {
      return res.status(403).json({ error: "Permission denied to add master products." });
    }
    const body = pickFields(req.body || {}, MASTER_PRODUCT_WRITABLE);
    if (body.mrp !== undefined) body.mrp = Number(body.mrp);
    body.barcode = body.barcode !== undefined ? String(body.barcode).trim() : "";
    const tags = normaliseSearchTags(req.body?.searchTags);
    if (tags !== undefined) body.searchTags = tags;
    const extraCats = normaliseExtraList(req.body?.extraCategories);
    if (extraCats !== undefined) body.extraCategories = extraCats;
    const extraSubs = normaliseExtraList(req.body?.extraSubCategories);
    if (extraSubs !== undefined) body.extraSubCategories = extraSubs;
    const replaceExistingBarcode = req.isAdmin && req.body?.replaceExistingBarcode === true;
    if (body.barcode) {
      const conflict = await findBarcodeConflict(body.barcode);
      if (conflict) {
        if (!replaceExistingBarcode) {
          return res.status(409).json({
            error: `Barcode "${body.barcode}" is already linked to "${conflict.name}"${conflict.qnty ? ` (${conflict.qnty})` : ""}.`,
            existingProduct: conflict,
          });
        }
        await clearBarcodeFromOtherProducts(body.barcode);
        invalidateShopLeanMenuCache();
      }
    }
    const p = new MasterProduct(body);
    await p.save();
    invalidateMasterCatalogCache();
    res.json(p);
  } catch (err) { return sendBarcodeErrorOr500(res, err, req.body?.barcode); }
});

// ⚖️ Admin / Shop Add Variant to MasterProduct
// Allows adding a different pack size/weight to an existing MasterProduct
// Reuses category, brand, itemGroupId, description, nutrition, and optionally image
app.post("/master-products/add-variant", async (req, res, next) => {
  const adminToken = req.headers['x-admin-token'];
  if (adminToken && process.env.ADMIN_TOKEN && adminToken === process.env.ADMIN_TOKEN) {
    req.isAdmin = true;
    return next();
  }
  return requireShop(req, res, next);
}, async (req, res) => {
  try {
    if (!req.isAdmin && !req.shop?.canAddMasterProducts) {
      return res.status(403).json({ error: "Permission denied to add master product variants." });
    }

    const { baseProductId, qnty, mrp, name, barcode, image } = req.body || {};

    if (!baseProductId || !mongoose.isValidObjectId(baseProductId)) {
      return res.status(400).json({ error: "Valid baseProductId is required." });
    }
    const cleanQnty = String(qnty || "").trim();
    if (!cleanQnty) {
      return res.status(400).json({ error: "Pack size / quantity is required (e.g. 500g, 1L, 250ml)." });
    }
    const mrpVal = Number(mrp);
    if (!Number.isFinite(mrpVal) || mrpVal <= 0) {
      return res.status(400).json({ error: "Valid MRP is required." });
    }

    const baseProduct = await MasterProduct.findById(baseProductId);
    if (!baseProduct) {
      return res.status(404).json({ error: "Base master product not found." });
    }

    // Ensure itemGroupId exists so both original and new variant are grouped together in customer app
    let groupId = baseProduct.itemGroupId ? String(baseProduct.itemGroupId).trim() : "";
    if (!groupId) {
      const rawBrand = (!baseProduct.brand || String(baseProduct.brand).toLowerCase() === 'nan') ? '' : String(baseProduct.brand).toLowerCase().trim();
      let baseClean = String(baseProduct.name || '').toLowerCase()
        .replace(/\b\d+(\.\d+)?\s*(ml|l|ltr|litres?|liter|g|gm|gms|kg|kgs|pcs?|pieces?|pack|units?)\b/gi, '')
        .replace(/[([{\-].*?[)\]}]/g, '')
        .replace(/\b(pouch|tetra\s*pack|tetrapak|bottle|pet\s*bottle|carton|box|jar|can|tin|poly\s*pack)\b/gi, '')
        .trim().replace(/[^a-z0-9]/g, '_').replace(/_+/g, '_').slice(0, 30);
      groupId = 'GRP_' + (rawBrand ? (rawBrand.replace(/[^a-z0-9]/g, '_') + '_') : '') + (baseClean || baseProduct._id.toString().slice(-6)).toUpperCase();

      baseProduct.itemGroupId = groupId;
      await baseProduct.save();
    }

    // Check if variant with this itemGroupId and qnty already exists in MasterProduct
    let variantProduct = await MasterProduct.findOne({
      itemGroupId: groupId,
      qnty: { $regex: new RegExp(`^${escapeRegex(cleanQnty)}$`, 'i') }
    });

    if (variantProduct) {
      return res.status(409).json({
        error: `A variant with pack size "${cleanQnty}" already exists in this group (${variantProduct.name}).`,
        product: variantProduct
      });
    }

    const cleanBarcode = barcode ? String(barcode).trim() : "";
    if (cleanBarcode) {
      const conflict = await findBarcodeConflict(cleanBarcode);
      if (conflict) {
        return res.status(409).json({
          error: `Barcode "${cleanBarcode}" is already linked to "${conflict.name}"${conflict.qnty ? ` (${conflict.qnty})` : ""}.`,
          existingProduct: conflict,
        });
      }
    }

    // Determine variant name
    let variantName = name ? String(name).trim() : "";
    if (!variantName) {
      if (baseProduct.qnty && baseProduct.name.toLowerCase().includes(baseProduct.qnty.toLowerCase())) {
        variantName = baseProduct.name.replace(new RegExp(escapeRegex(baseProduct.qnty), 'i'), cleanQnty);
      } else {
        variantName = `${baseProduct.name} ${cleanQnty}`.trim();
      }
    }

    const finalImage = (image && String(image).trim()) ? String(image).trim() : baseProduct.image;

    variantProduct = new MasterProduct({
      name: variantName,
      brand: baseProduct.brand,
      category: baseProduct.category,
      subCategory: baseProduct.subCategory,
      section: baseProduct.section,
      image: finalImage,
      emoji: baseProduct.emoji,
      description: baseProduct.description,
      ingredients: baseProduct.ingredients,
      manufacturer: baseProduct.manufacturer,
      manufactureraddress: baseProduct.manufactureraddress,
      isVeg: baseProduct.isVeg,
      energy: baseProduct.energy,
      protein: baseProduct.protein,
      carbs: baseProduct.carbs,
      sugar: baseProduct.sugar,
      fat: baseProduct.fat,
      itemGroupId: groupId,
      qnty: cleanQnty,
      mrp: mrpVal,
      barcode: cleanBarcode,
      searchTags: Array.isArray(baseProduct.searchTags) ? [...baseProduct.searchTags] : [],
      relatedProducts: Array.isArray(baseProduct.relatedProducts) ? [...baseProduct.relatedProducts] : [],
      substitutes: Array.isArray(baseProduct.substitutes) ? [...baseProduct.substitutes] : []
    });

    await variantProduct.save();
    invalidateMasterCatalogCache();

    res.json({
      success: true,
      product: variantProduct
    });
  } catch (err) {
    console.error("master-products/add-variant error:", err);
    return sendBarcodeErrorOr500(res, err, req.body?.barcode);
  }
});

async function getMasterCatalogWithDocs() {
  if (_masterCache.data && _masterCache.searchDocs && Date.now() - _masterCache.at < 5 * 60 * 1000) {
    return { list: _masterCache.data, searchDocs: _masterCache.searchDocs };
  }
  if (_masterCache.inFlight) {
    return _masterCache.inFlight;
  }
  _masterCache.inFlight = MasterProduct.find({})
    .select("name brand category subCategory extraCategories extraSubCategories section mrp qnty emoji image isVeg itemGroupId barcode searchTags")
    .sort({ name: 1 })
    .lean()
    .then(list => {
      const searchDocs = list.map(buildProductSearchDoc);
      _masterCache.data = list;
      _masterCache.searchDocs = searchDocs;
      _masterCache.at = Date.now();
      _masterCache.inFlight = null;
      return { list, searchDocs };
    })
    .catch(err => {
      _masterCache.inFlight = null;
      throw err;
    });
  return _masterCache.inFlight;
}

async function getMasterCatalogCached() {
  const { list } = await getMasterCatalogWithDocs();
  return list;
}

// Slim, cached master catalog for feed & search. Detail fields (description, ingredients, nutrition)
// are lazy-loaded on-demand via GET /master-products/:id when a user opens the ProductModal.
app.get("/master-products", async (req, res) => {
  try {
    res.set("Cache-Control", "public, max-age=300, stale-while-revalidate=600");
    const qRaw = String(req.query.q || "").trim();
    const categoryRaw = String(req.query.category || "").trim().toLowerCase();
    const brandRaw = String(req.query.brand || "").trim().toLowerCase();
    const hasPagination = req.query.page !== undefined || req.query.limit !== undefined;

    const { list: all, searchDocs } = await getMasterCatalogWithDocs();

    if (!qRaw && !categoryRaw && !brandRaw) {
      if (hasPagination) {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
        const skip = (page - 1) * limit;
        const items = all.slice(skip, skip + limit);
        return res.json({
          items,
          total: all.length,
          page,
          limit,
          totalPages: Math.max(1, Math.ceil(all.length / limit)),
          hasMore: skip + items.length < all.length,
        });
      }
      return res.json(all);
    }

    const qMeta = qRaw ? prepareBackendSearchQuery(qRaw) : null;
    const hasQuery = Boolean(qMeta && qMeta.cleanTokens.length > 0);
    const scored = [];

    for (let i = 0; i < all.length; i++) {
      const m = all[i];
      if (!m) continue;
      if (categoryRaw) {
        const matchesPrimary = (m.category || "").toLowerCase().includes(categoryRaw);
        const matchesExtra = Array.isArray(m.extraCategories) && m.extraCategories.some(c => String(c || "").toLowerCase().includes(categoryRaw));
        if (!matchesPrimary && !matchesExtra) continue;
      }
      if (brandRaw && (m.brand || "").toLowerCase() !== brandRaw) continue;

      if (hasQuery) {
        const score = scoreBackendProduct(searchDocs[i], qMeta, true);
        if (score <= 0) continue;
        scored.push({ item: m, score });
      } else {
        scored.push({ item: m, score: 0 });
      }
    }

    if (hasQuery) {
      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return (a.item.name || "").localeCompare(b.item.name || "");
      });
    }

    if (hasPagination) {
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
      const skip = (page - 1) * limit;
      const total = scored.length;
      const items = scored.slice(skip, skip + limit).map(entry => entry.item);
      return res.json({
        items,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        hasMore: skip + items.length < total,
      });
    }

    const products = scored.slice(0, 200).map(entry => entry.item);
    res.json(products);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Lazy-loaded by ProductModal so the customer feed can ship a slim product payload
// and only fetch description/ingredients/nutrition when a user opens a product.
app.get("/master-products/:id", async (req, res) => {
  try {
    const product = await MasterProduct.findById(req.params.id).lean();
    if (!product) return res.status(404).json({ error: "Product not found." });
    res.json(product);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ⚠️ THE KILL SWITCH: PURGE ALL PRODUCTS (For Pydroid Script)
// Note: Placed above /:id to ensure Express routes it correctly. Now admin-
// gated AND requires an explicit confirm body so a stray DELETE can't wipe
// the catalog. To purge: send { "confirm": "PURGE-ALL-PRODUCTS" } in the body.
app.delete("/master-products/purge-all", requireAdmin, async (req, res) => {
  try {
    if (req.body?.confirm !== 'PURGE-ALL-PRODUCTS') {
      return res.status(400).json({ error: 'Missing confirmation. Pass {"confirm":"PURGE-ALL-PRODUCTS"}' });
    }
    const masterResult = await MasterProduct.deleteMany({});
    invalidateMasterCatalogCache();

    // Wipe them from all shop inventories too so your React app doesn't crash trying to load deleted products
    await Shop.updateMany({}, { $set: { inventory: [] } });

    res.json({
      message: "🧹 Master Database & Shop Inventories wiped clean!",
      deletedCount: masterResult.deletedCount
    });
  } catch (error) {
    res.status(500).json({ error: "Failed to purge database." });
  }
});

// 🗑️  DELETE A SINGLE PRODUCT (For Admin UI)
app.delete("/master-products/:id", requireAdmin, async (req, res) => {
  try {
    const deletedProduct = await MasterProduct.findByIdAndDelete(req.params.id);
    if (!deletedProduct) {
      return res.status(404).json({ error: "Product not found." });
    }
    invalidateMasterCatalogCache();

    // Pull this product from all Shop Inventories here so it doesn't leave ghost items
    await Shop.updateMany({}, { $pull: { inventory: { product: req.params.id } } });

    res.json({ message: "Product deleted successfully!" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch("/master-products/:id", requireAdmin, async (req, res) => {
  try {
    const updateData = pickFields(req.body || {}, MASTER_PRODUCT_WRITABLE);
    if (updateData.mrp !== undefined) updateData.mrp = Number(updateData.mrp);
    const replaceExistingBarcode = req.body?.replaceExistingBarcode === true;
    if (updateData.barcode !== undefined) {
      updateData.barcode = String(updateData.barcode || "").trim();
      if (updateData.barcode) {
        const conflict = await findBarcodeConflict(updateData.barcode, req.params.id);
        if (conflict) {
          if (!replaceExistingBarcode) {
            return res.status(409).json({
              error: `Barcode "${updateData.barcode}" is already linked to "${conflict.name}"${conflict.qnty ? ` (${conflict.qnty})` : ""}.`,
              existingProduct: conflict,
            });
          }
          await clearBarcodeFromOtherProducts(updateData.barcode, req.params.id);
        }
      }
    }
    const tags = normaliseSearchTags(req.body?.searchTags);
    if (tags !== undefined) updateData.searchTags = tags;
    const extraCats = normaliseExtraList(req.body?.extraCategories);
    if (extraCats !== undefined) updateData.extraCategories = extraCats;
    const extraSubs = normaliseExtraList(req.body?.extraSubCategories);
    if (extraSubs !== undefined) updateData.extraSubCategories = extraSubs;
    const updatedProduct = await MasterProduct.findByIdAndUpdate(req.params.id, updateData, { new: true });
    invalidateMasterCatalogCache();
    invalidateShopLeanMenuCache();
    res.json(updatedProduct);
  } catch (err) {
    return sendBarcodeErrorOr500(res, err, req.body?.barcode, req.params.id);
  }
});

// 🔫 ADMIN BARCODE LOOKUP & REASSIGN/UNLINK + CATALOG CLEANUP TOOLS
app.get("/admin/barcode-lookup", requireAdmin, async (req, res) => {
  try {
    const cleanCode = String(req.query.code || "").trim();
    if (!cleanCode || cleanCode.length < 3) {
      return res.status(400).json({ error: "Valid barcode is required." });
    }
    const product = await MasterProduct.findOne({ barcode: cleanCode }).lean();
    if (!product) {
      return res.json({ found: false, barcode: cleanCode, product: null });
    }
    res.json({ found: true, barcode: cleanCode, product });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/admin/barcode-reassign", requireAdmin, async (req, res) => {
  try {
    const cleanBarcode = String(req.body?.barcode || "").trim();
    const targetProductId = String(req.body?.targetProductId || "").trim();
    const sourceProductId = String(req.body?.sourceProductId || "").trim();
    const unlinkOnly = req.body?.unlinkOnly === true;

    if (!cleanBarcode && !sourceProductId) {
      return res.status(400).json({ error: "barcode or sourceProductId is required." });
    }

    let clearedProducts = [];
    if (cleanBarcode) {
      clearedProducts = await clearBarcodeFromOtherProducts(cleanBarcode, unlinkOnly ? null : targetProductId);
    }
    if (sourceProductId && mongoose.isValidObjectId(sourceProductId) && sourceProductId !== targetProductId) {
      const prev = await MasterProduct.findByIdAndUpdate(
        sourceProductId,
        { $set: { barcode: "" } },
        { new: false }
      ).select('_id name qnty barcode').lean();
      if (prev && prev.barcode && !clearedProducts.some(p => String(p._id) === String(prev._id))) {
        clearedProducts.push(prev);
      }
    }

    if (unlinkOnly) {
      invalidateMasterCatalogCache();
      invalidateShopLeanMenuCache();
      return res.json({ success: true, unlinked: true, clearedProducts });
    }

    if (!targetProductId || !mongoose.isValidObjectId(targetProductId)) {
      return res.status(400).json({ error: "Valid targetProductId is required." });
    }
    if (!cleanBarcode || cleanBarcode.length < 3) {
      return res.status(400).json({ error: "Valid barcode is required." });
    }

    const updatedTarget = await MasterProduct.findByIdAndUpdate(
      targetProductId,
      { $set: { barcode: cleanBarcode } },
      { new: true }
    ).lean();
    if (!updatedTarget) {
      return res.status(404).json({ error: "Target product not found." });
    }

    invalidateMasterCatalogCache();
    invalidateShopLeanMenuCache();
    res.json({ success: true, product: updatedTarget, clearedProducts });
  } catch (err) {
    return sendBarcodeErrorOr500(res, err, req.body?.barcode, req.body?.targetProductId);
  }
});

// Bulk-merge duplicate Category, SubCategory, or Brand strings safely across MasterCatalog
app.post("/admin/catalog-cleanup/merge-field", requireAdmin, async (req, res) => {
  try {
    const field = String(req.body?.field || "").trim();
    const toValue = String(req.body?.toValue || "").trim();
    const fromValuesRaw = Array.isArray(req.body?.fromValues) ? req.body.fromValues : [];
    const fromValues = fromValuesRaw.map(v => String(v ?? "")).filter(v => v !== toValue);

    if (!['category', 'subCategory', 'brand'].includes(field)) {
      return res.status(400).json({ error: "field must be category, subCategory, or brand." });
    }
    if (!toValue) {
      return res.status(400).json({ error: "Target value (toValue) is required." });
    }
    if (fromValues.length === 0) {
      return res.status(400).json({ error: "At least one source value (fromValues) different from target is required." });
    }

    const result = await MasterProduct.updateMany(
      { [field]: { $in: fromValues } },
      { $set: { [field]: toValue } }
    );

    // Also normalize matching values inside extraCategories / extraSubCategories if applicable
    if (field === 'category' || field === 'subCategory') {
      const extraField = field === 'category' ? 'extraCategories' : 'extraSubCategories';
      const docsWithExtra = await MasterProduct.find({ [extraField]: { $in: fromValues } })
        .select(`_id ${field} ${extraField}`)
        .lean();
      if (docsWithExtra.length > 0) {
        const fromSet = new Set(fromValues);
        const bulkOps = docsWithExtra.map(doc => {
          const primaryVal = String(doc[field] || "").trim();
          const nextExtras = Array.from(new Set(
            (doc[extraField] || [])
              .map(v => (fromSet.has(v) ? toValue : v))
              .map(v => String(v || "").trim())
              .filter(v => v && v !== primaryVal)
          ));
          return {
            updateOne: {
              filter: { _id: doc._id },
              update: { $set: { [extraField]: nextExtras } }
            }
          };
        });
        if (bulkOps.length > 0) await MasterProduct.bulkWrite(bulkOps);
      }
    }

    invalidateMasterCatalogCache();
    invalidateShopLeanMenuCache();

    res.json({
      success: true,
      field,
      toValue,
      matchedCount: result.matchedCount ?? result.n ?? 0,
      modifiedCount: result.modifiedCount ?? result.nModified ?? 0,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Data-safe duplicate MasterProduct merge: remaps all Shop inventory & combo refs to keepId before deleting removeIds
app.post("/admin/catalog-cleanup/deduplicate-products", requireAdmin, async (req, res) => {
  try {
    const keepId = String(req.body?.keepId || "").trim();
    const removeIdsRaw = Array.isArray(req.body?.removeIds) ? req.body.removeIds : [];
    const removeIds = Array.from(new Set(removeIdsRaw.map(id => String(id || "").trim())))
      .filter(id => id && id !== keepId && mongoose.isValidObjectId(id));

    if (!keepId || !mongoose.isValidObjectId(keepId)) {
      return res.status(400).json({ error: "Valid keepId is required." });
    }
    if (removeIds.length === 0) {
      return res.status(400).json({ error: "At least one valid removeId is required." });
    }

    const keepDoc = await MasterProduct.findById(keepId);
    if (!keepDoc) {
      return res.status(404).json({ error: "Kept product not found." });
    }
    const removeDocs = await MasterProduct.find({ _id: { $in: removeIds } }).lean();
    if (removeDocs.length === 0) {
      return res.status(404).json({ error: "No duplicate products found to remove." });
    }

    // Preserve useful metadata onto keepDoc if missing (without risking barcode conflicts)
    let keepDirty = false;
    for (const dup of removeDocs) {
      if (!keepDoc.image && dup.image) { keepDoc.image = dup.image; keepDirty = true; }
      if (!keepDoc.brand && dup.brand) { keepDoc.brand = dup.brand; keepDirty = true; }
      if (!keepDoc.subCategory && dup.subCategory) { keepDoc.subCategory = dup.subCategory; keepDirty = true; }
      if (!keepDoc.description && dup.description) { keepDoc.description = dup.description; keepDirty = true; }
    }
    if (keepDirty) await keepDoc.save();

    // Safely remap every Shop's inventory & combos from removeIds -> keepId
    const removeSet = new Set(removeIds);
    const affectedShops = await Shop.find({
      $or: [
        { 'inventory.product': { $in: removeIds } },
        { 'combos.productIds': { $in: removeIds } }
      ]
    });

    let shopsUpdated = 0;
    for (const shop of affectedShops) {
      let changed = false;
      const seenProductIds = new Set();
      const nextInventory = [];

      // First pass: record if keepId is already in shop.inventory
      const hasKeep = (shop.inventory || []).some(item => item?.product && String(item.product) === keepId);

      for (const item of shop.inventory || []) {
        if (!item?.product) continue;
        const pid = String(item.product);
        if (removeSet.has(pid)) {
          changed = true;
          if (!hasKeep && !seenProductIds.has(keepId)) {
            item.product = keepDoc._id;
            seenProductIds.add(keepId);
            nextInventory.push(item);
          }
          // If shop already had keepId (or another removed duplicate was already mapped), skip duplicate entry
          continue;
        }
        if (!seenProductIds.has(pid)) {
          seenProductIds.add(pid);
          nextInventory.push(item);
        }
      }

      if (changed) shop.inventory = nextInventory;

      for (const combo of shop.combos || []) {
        if (Array.isArray(combo.productIds) && combo.productIds.some(pid => removeSet.has(String(pid)))) {
          combo.productIds = Array.from(new Set(
            combo.productIds.map(pid => (removeSet.has(String(pid)) ? keepDoc._id : pid)).map(String)
          ));
          changed = true;
        }
      }

      if (changed) {
        await shop.save();
        invalidateShopLeanMenuCache(shop._id);
        shopsUpdated += 1;
      }
    }

    // Update any ShopCatalogRequest pointers safely
    await ShopCatalogRequest.updateMany(
      { createdMasterProductId: { $in: removeIds } },
      { $set: { createdMasterProductId: keepDoc._id } }
    );

    // Delete duplicates only after all Shop references have been migrated
    const delRes = await MasterProduct.deleteMany({ _id: { $in: removeIds } });

    invalidateMasterCatalogCache();
    invalidateShopLeanMenuCache();

    res.json({
      success: true,
      keptId: keepId,
      removedCount: delRes.deletedCount || 0,
      shopsUpdated,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 🌟 UPDATED BULK UPLOAD WITH QC GATEKEEPER 🌟
app.post("/master-products/bulk-upload", requireAdmin, memoryUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No CSV file was uploaded.' });
    const jsonArray = await csv().fromString(req.file.buffer.toString('utf8'));

    const existingDocs = await MasterProduct.find({ barcode: { $type: 'string', $gt: '' } })
      .select('barcode')
      .lean();
    const seenBarcodes = new Set(existingDocs.map(d => String(d.barcode).trim()).filter(Boolean));

    const formattedProducts = [];
    let skippedCount = 0;
    let duplicateBarcodeCount = 0;

    jsonArray.forEach((row) => {
      // THE QC GATEKEEPER: Reject if missing critical data
      if (!row.name || !row.mrp || (!row.image && !row.emoji)) {
        skippedCount++;
        return; // Skip this product
      }

      const cleanBarcode = row.barcode ? String(row.barcode).trim() : "";
      if (cleanBarcode) {
        if (seenBarcodes.has(cleanBarcode)) {
          duplicateBarcodeCount++;
          return; // Skip duplicate barcode safely
        }
        seenBarcodes.add(cleanBarcode);
      }

      formattedProducts.push({
        name: row.name,
        brand: row.brand || "Generic",
        category: row.category || "Uncategorized",
        mrp: Number(row.mrp) || 0,
        qnty: row.qnty || "1 unit",
        emoji: row.emoji || "",
        image: row.image || "",
        barcode: cleanBarcode,
        searchTags: row.searchTags ? row.searchTags.split(',').map(tag => tag.trim()) : [],
        itemGroupId: row.itemGroupId || "",
        isVeg: String(row.isVeg).toLowerCase() === 'true',
        description: row.description || "",
        manufacturer: row.manufacturer || "",
        energy: row.energy || "",
        protein: row.protein || "",
        carbs: row.carbs || "",
        sugar: row.sugar || "",
        fat: row.fat || "",
        ingredients: row.ingredients || "",
        manufactureraddress: row.manufactureraddress || ""
      });
    });

    if (formattedProducts.length > 0) {
      await MasterProduct.insertMany(formattedProducts);
      invalidateMasterCatalogCache();
    }

    const skipParts = [];
    if (skippedCount > 0) skipParts.push(`${skippedCount} missing required data`);
    if (duplicateBarcodeCount > 0) skipParts.push(`${duplicateBarcodeCount} duplicate barcodes`);

    res.status(200).json({
      message: `Success! Added ${formattedProducts.length} products to the catalog.`,
      skipped: skipParts.length > 0 ? `Skipped ${skipParts.join(' & ')}.` : "All items passed QC."
    });
  } catch (error) {
    return sendBarcodeErrorOr500(res, error);
  }
});


// ==========================================
// ⚡ DYNAMIC BULK IMPORT ROUTE
// ==========================================
// Now gated by either the shop's own bearer token (the shop is editing its own
// inventory from the dashboard) OR the admin X-Admin-Token (admin one-click
// stocking). Previously anonymous — any visitor could replace any shop's
// inventory at any discount.
const requireShopOrAdmin = async (req, res, next) => {
  const adminToken = req.headers['x-admin-token'];
  if (adminToken && process.env.ADMIN_TOKEN && adminToken === process.env.ADMIN_TOKEN) {
    req.isAdmin = true;
    return next();
  }
  return requireShop(req, res, next);
};

app.post("/shops/:shopId/bulk-import", requireShopOrAdmin, async (req, res) => {
  try {
    const { shopId } = req.params;
    // Shop callers can only stock their own store; admin can stock any.
    if (!req.isAdmin && req.shop && req.shop._id.toString() !== shopId) {
      return res.status(403).json({ error: "Cannot bulk-import into another shop" });
    }

    // 🚀 Grab the dynamic discount from the frontend (defaults to 0 if not sent)
    // Clamp 0–95% — keeps a typo (or malicious 99) from torching margins.
    const discountPercent = Math.max(0, Math.min(95, Number(req.body.discountPercent) || 0));

    // 1. Fetch ALL Master Products
    const masterProducts = await MasterProduct.find({});

    if (!masterProducts || masterProducts.length === 0) {
      return res.status(400).json({ error: "Master catalog is empty!" });
    }

    // 2. Format them for your Shop.inventory schema with the dynamic discount
    const newInventoryArray = masterProducts.map(product => {
      const baseMrp = Number(product.mrp) || 0;

      // 🧮 Math: If input is 10%, multiplier becomes 0.90. Round (don't floor)
      // so consistent under-rounding doesn't quietly erode revenue.
      const discountMultiplier = (100 - discountPercent) / 100;
      const discountedPrice = Math.round(baseMrp * discountMultiplier);

      return {
        product: product._id,         // References MasterProduct
        sellingPrice: discountedPrice, // Dynamically discounted price
        stockCount: 100,
        inStock: true
      };
    });

    // 3. Completely replace the shop's existing inventory array. Use the
    // updated doc to detect "no such shop" — silent no-op used to return 200
    // even if the shopId was garbage or pointed at a deleted shop.
    if (!mongoose.isValidObjectId(shopId)) {
      return res.status(400).json({ error: "Invalid shopId" });
    }
    const updated = await Shop.findByIdAndUpdate(
      shopId,
      { $set: { inventory: newInventoryArray } },
      { new: true }
    );
    if (!updated) return res.status(404).json({ error: "Shop not found" });
    invalidateShopLeanMenuCache(shopId);

    res.status(200).json({
      success: true,
      message: `Successfully imported ${newInventoryArray.length} products with a ${discountPercent}% discount!`
    });

  } catch (error) {
    console.error("Bulk Import Error:", error);
    res.status(500).json({ error: "Failed to bulk import products." });
  }
});


// ==========================================
// 🔎 MISSED SEARCH ROUTES
// ==========================================

// Log a search that returned zero results. Upsert on lowercased term —
// count++, dedupe userIds/pincodes, refresh lastSearchedAt. Idempotent
// from the client's POV; the frontend can call once per zero-result
// term and we won't blow up on repeats. Rate-limited to keep a single
// abusive client from spawning thousands of MissedSearch docs per minute.
app.post("/missed-searches", rateLimit('missed-searches', 30, 60 * 1000), async (req, res) => {
  try {
    const rawTerm = String(req.body?.term || "").trim().toLowerCase();
    if (rawTerm.length < 2 || rawTerm.length > 80) {
      return res.status(400).json({ error: "term must be 2-80 chars" });
    }
    const pincode = String(req.body?.pincode || "").trim();
    const userId = String(req.body?.userId || "").trim();

    const update = {
      $inc: { count: 1 },
      $set: { lastSearchedAt: new Date() },
      $setOnInsert: { term: rawTerm, createdAt: new Date(), resolved: false },
    };
    const addToSet = {};
    if (pincode && /^\d{6}$/.test(pincode)) addToSet.pincodes = pincode;
    if (userId && mongoose.isValidObjectId(userId)) addToSet.userIds = userId;
    if (Object.keys(addToSet).length) update.$addToSet = addToSet;

    const doc = await MissedSearch.findOneAndUpdate(
      { term: rawTerm },
      update,
      { upsert: true, new: true }
    );
    res.json({ success: true, missedSearch: doc });
  } catch (err) {
    console.error("missed-searches POST failed:", err);
    res.status(500).json({ error: "Failed to log search" });
  }
});

// List missed searches for admin. ?resolved=false (default) hides done.
// ?sort=count (default) | lastSearchedAt
app.get("/missed-searches", requireAdmin, async (req, res) => {
  try {
    const resolvedParam = String(req.query.resolved || "false");
    const filter = {};
    if (resolvedParam !== "all") filter.resolved = resolvedParam === "true";

    const sortKey = req.query.sort === "lastSearchedAt" ? "lastSearchedAt" : "count";
    const sort = sortKey === "count"
      ? { count: -1, lastSearchedAt: -1 }
      : { lastSearchedAt: -1, count: -1 };

    const docs = await MissedSearch.find(filter).sort(sort).limit(500);
    res.json(docs);
  } catch (err) {
    console.error("missed-searches GET failed:", err);
    res.status(500).json({ error: "Failed to fetch missed searches" });
  }
});

// Toggle resolved state — admin clicks "Mark resolved" once a matching
// product is added, or unticks if they were wrong.
app.patch("/missed-searches/:id/resolve", requireAdmin, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid id" });
    }
    const resolved = req.body?.resolved !== false; // default true
    const doc = await MissedSearch.findByIdAndUpdate(
      req.params.id,
      { $set: { resolved } },
      { new: true }
    );
    if (!doc) return res.status(404).json({ error: "Not found" });
    res.json(doc);
  } catch (err) {
    console.error("missed-searches PATCH failed:", err);
    res.status(500).json({ error: "Failed to update" });
  }
});

app.delete("/missed-searches/:id", requireAdmin, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: "Invalid id" });
    }
    const doc = await MissedSearch.findByIdAndDelete(req.params.id);
    if (!doc) return res.status(404).json({ error: "Not found" });
    res.json({ success: true });
  } catch (err) {
    console.error("missed-searches DELETE failed:", err);
    res.status(500).json({ error: "Failed to delete" });
  }
});


// ==========================================
// 🎯 RANKING CONFIG ROUTES
// ==========================================

// Read-or-create. Fast path — the customer apps call this on every boot,
// so we keep the work minimal.
app.get("/ranking-config", async (_req, res) => {
  try {
    let doc = await RankingConfig.findOne({ singleton: 'main' });
    if (!doc) {
      doc = await RankingConfig.create({ singleton: 'main', enabled: false, brandOrder: [] });
    }
    res.json(doc);
  } catch (err) {
    console.error("ranking-config GET failed:", err);
    res.status(500).json({ error: "Failed to fetch config" });
  }
});

// Admin save. Whole-document replace of the editable fields; brand names
// are lowercased + trimmed + de-duped here so the frontend doesn't have
// to be careful.
app.put("/ranking-config", requireAdmin, async (req, res) => {
  try {
    const enabled = req.body?.enabled !== false; // default true on save
    const rawList = Array.isArray(req.body?.brandOrder) ? req.body.brandOrder : [];
    const seen = new Set();
    const brandOrder = [];
    for (const raw of rawList) {
      const v = String(raw || '').trim().toLowerCase();
      if (!v || seen.has(v)) continue;
      seen.add(v);
      brandOrder.push(v);
    }
    const doc = await RankingConfig.findOneAndUpdate(
      { singleton: 'main' },
      { $set: { enabled, brandOrder, updatedAt: new Date() } },
      { new: true, upsert: true }
    );
    res.json(doc);
  } catch (err) {
    console.error("ranking-config PUT failed:", err);
    res.status(500).json({ error: "Failed to save config" });
  }
});

// ==========================================
// 🪙 LOYALTY COINS CONFIG & ANALYTICS API
// ==========================================
app.get("/coin-config", async (_req, res) => {
  try {
    const config = await getCoinConfig();
    res.json(config);
  } catch (err) {
    console.error("coin-config GET failed:", err);
    res.status(500).json({ error: "Failed to fetch coin config" });
  }
});

app.put("/coin-config", requireAdmin, async (req, res) => {
  try {
    const normalized = normalizeCoinConfig({ ...(req.body || {}), updatedAt: new Date() });
    const doc = await CoinConfig.findOneAndUpdate(
      { singleton: 'main' },
      { $set: normalized },
      { new: true, upsert: true }
    ).lean();
    const clean = normalizeCoinConfig(doc);
    coinConfigCache = { data: clean, expiresAt: Date.now() + 60 * 1000 };
    res.json(clean);
  } catch (err) {
    console.error("coin-config PUT failed:", err);
    res.status(500).json({ error: "Failed to save coin config" });
  }
});

app.get("/admin/coins/analytics", requireAdmin, async (req, res) => {
  try {
    const range = String(req.query.range || 'all').toLowerCase();
    const now = new Date();
    let sinceDate = null;
    if (range === 'today') {
      sinceDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    } else if (range === '7d') {
      sinceDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    } else if (range === '30d') {
      sinceDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    }

    const orderMatch = {
      status: { $not: /cancel|reject/i },
      ...(sinceDate ? { createdAt: { $gte: sinceDate } } : {}),
    };

    const [coinConfig, shops, perShopStats, walletAgg] = await Promise.all([
      getCoinConfig(),
      Shop.find({})
        .select('name phone pincode isOpen coinsRedeemEnabled coinsEarnEnabled')
        .sort({ name: 1 })
        .lean(),
      Order.aggregate([
        { $match: orderMatch },
        {
          $group: {
            _id: '$shopId',
            coinsGiven: { $sum: { $ifNull: ['$coinsEarned', 0] } },
            onlineCoinsGiven: {
              $sum: {
                $cond: [{ $ne: ['$orderSource', 'POS'] }, { $ifNull: ['$coinsEarned', 0] }, 0]
              }
            },
            posCoinsGiven: {
              $sum: {
                $cond: [{ $eq: ['$orderSource', 'POS'] }, { $ifNull: ['$coinsEarned', 0] }, 0]
              }
            },
            coinsUsed: { $sum: { $ifNull: ['$coinsUsed', 0] } },
            earnOrdersCount: {
              $sum: { $cond: [{ $gt: [{ $ifNull: ['$coinsEarned', 0] }, 0] }, 1, 0] }
            },
            redeemOrdersCount: {
              $sum: { $cond: [{ $gt: [{ $ifNull: ['$coinsUsed', 0] }, 0] }, 1, 0] }
            },
            totalOrdersCount: { $sum: 1 },
          }
        }
      ]),
      User.aggregate([
        {
          $group: {
            _id: null,
            totalUserWalletCoins: { $sum: { $ifNull: ['$coins', 0] } },
            usersWithCoins: { $sum: { $cond: [{ $gt: [{ $ifNull: ['$coins', 0] }, 0] }, 1, 0] } },
          }
        }
      ])
    ]);

    const statsByShopId = new Map();
    for (const row of perShopStats) {
      if (row?._id) statsByShopId.set(String(row._id), row);
    }

    const coinsPerRupee = coinConfig.coinsPerRupee || 10;
    let totalCoinsIssued = 0;
    let totalCoinsRedeemed = 0;
    let ordersWithEarn = 0;
    let ordersWithRedeem = 0;
    let totalOrdersAnalyzed = 0;

    const shopRows = shops.map(shop => {
      const st = statsByShopId.get(String(shop._id)) || {};
      const coinsGiven = Number(st.coinsGiven) || 0;
      const onlineCoinsGiven = Number(st.onlineCoinsGiven) || 0;
      const posCoinsGiven = Number(st.posCoinsGiven) || 0;
      const coinsUsed = Number(st.coinsUsed) || 0;
      const earnCount = Number(st.earnOrdersCount) || 0;
      const redeemCount = Number(st.redeemOrdersCount) || 0;
      const totalCount = Number(st.totalOrdersCount) || 0;

      totalCoinsIssued += coinsGiven;
      totalCoinsRedeemed += coinsUsed;
      ordersWithEarn += earnCount;
      ordersWithRedeem += redeemCount;
      totalOrdersAnalyzed += totalCount;

      return {
        _id: shop._id,
        name: shop.name,
        phone: shop.phone,
        pincode: shop.pincode,
        isOpen: shop.isOpen !== false,
        coinsRedeemEnabled: shop.coinsRedeemEnabled !== false,
        coinsEarnEnabled: shop.coinsEarnEnabled !== false,
        coinsGiven,
        onlineCoinsGiven,
        posCoinsGiven,
        coinsUsed,
        discountRupees: Number((coinsUsed / coinsPerRupee).toFixed(2)),
        earnOrdersCount: earnCount,
        redeemOrdersCount: redeemCount,
        totalOrdersCount: totalCount,
        netCoinsDelta: coinsGiven - coinsUsed,
      };
    }).sort((a, b) => (b.coinsGiven + b.coinsUsed) - (a.coinsGiven + a.coinsUsed) || a.name.localeCompare(b.name));

    const walletSummary = walletAgg[0] || {};
    res.json({
      config: coinConfig,
      summary: {
        totalCoinsIssued,
        totalCoinsRedeemed,
        totalDiscountRupees: Number((totalCoinsRedeemed / coinsPerRupee).toFixed(2)),
        netCoinsDelta: totalCoinsIssued - totalCoinsRedeemed,
        totalUserWalletCoins: Number(walletSummary.totalUserWalletCoins) || 0,
        usersWithCoins: Number(walletSummary.usersWithCoins) || 0,
        ordersWithEarn,
        ordersWithRedeem,
        totalOrdersAnalyzed,
      },
      shops: shopRows,
    });
  } catch (err) {
    console.error("admin/coins/analytics GET failed:", err);
    res.status(500).json({ error: "Failed to load coin analytics" });
  }
});

// Distinct brand list for the admin picker. We filter out empty/"nan"
// entries because the master catalog has historically contained both.
app.get("/brands", async (_req, res) => {
  try {
    const raw = await MasterProduct.distinct("brand");
    const cleaned = Array.from(new Set(
      raw
        .map(b => String(b || '').trim())
        .filter(b => b && b.toLowerCase() !== 'nan')
    )).sort((a, b) => a.localeCompare(b));
    res.json(cleaned);
  } catch (err) {
    console.error("brands GET failed:", err);
    res.status(500).json({ error: "Failed to fetch brands" });
  }
});


// ==========================================
// 🚨 UNRESPONSIVE-SHOP ESCALATION WORKER
// ==========================================
// Scans every 30s for Pending orders and escalates by age:
//   T+2min  → loud push + SMS to shop owner
//   T+5min  → automated voice call to shop owner
//   T+15min → auto-cancel, refund coins, flag UPI refund (if paid), notify both
// Tier progress is persisted on the order so restarts don't double-fire and
// shops that accept mid-escalation stop receiving further escalation events.
const ESCALATION_TIERS = [
  { tier: 1, afterMs: 2 * 60 * 1000, name: 'sms+loud-push' },
  { tier: 2, afterMs: 5 * 60 * 1000, name: 'voice-call' },
  { tier: 3, afterMs: 15 * 60 * 1000, name: 'auto-cancel' },
];
const ESCALATION_MAX_AGE_MS = 24 * 60 * 60 * 1000; // safety: don't spam old/forgotten orders on first boot
const ESCALATION_SCAN_INTERVAL_MS = 30 * 1000;

async function fireEscalationTier(order, tier) {
  const shortId = order._id.toString().slice(-5).toUpperCase();
  const shopId = order.shopId?._id || order.shopId;
  const shopPhone = order.shopId?.phone || null;
  const amount = order.totalAmount;

  if (tier.tier === 1) {
    const title = '⚠️ ORDER WAITING — ACT NOW';
    const msg = `🚨 Order #${shortId} (₹${amount}) is still unaccepted. Tap Accept or Cancel immediately.`;
    await Notification.create({ shopId, orderId: order._id, type: 'new_order', title, message: msg });
    await sendPushNotification(shopId, title, msg);
    if (shopPhone) await sendSmsToPhone(shopPhone, `Zeepzy: Order #${shortId} (Rs.${amount}) waiting. Open app & accept now.`);
    return;
  }

  if (tier.tier === 2) {
    const script = `This is an urgent call from Zeepzy. Order ${shortId} for rupees ${amount} is still waiting for your acceptance. Please open the app and accept or cancel the order immediately.`;
    if (shopPhone) await placeVoiceCallToPhone(shopPhone, script);
    const title = '📞 AUTO-CALL PLACED';
    const msg = `Automated call sent for Order #${shortId} — please respond.`;
    await Notification.create({ shopId, orderId: order._id, type: 'new_order', title, message: msg });
    await sendPushNotification(shopId, title, msg);
    return;
  }

  if (tier.tier === 3) {
    await autoCancelOrder(order);
    return;
  }
}

// Generic cancellation + refund helper, shared by the auto-cancel worker, the
// admin force-cancel route, the shop-initiated cancel, and the user-initiated
// cancel. All four paths must refund identically or audits will diverge.
//
// opts:
//   statusLabel   — what to write to order.status (e.g. "Cancelled ❌ (by shop)")
//   customerTitle — push title shown to the customer
//   customerMsg   — push body shown to the customer
//   shopTitle     — push title shown to the shop (omit to skip)
//   shopMsg       — push body shown to the shop
async function cancelOrderWithRefund(order, opts) {
  const { statusLabel, customerTitle, customerMsg, shopTitle, shopMsg } = opts;
  const shortId = order._id.toString().slice(-5).toUpperCase();

  // Atomic claim — only one caller can move the order from "not-closed" to
  // the cancellation status. Two concurrent cancels (admin + worker, e.g.)
  // used to double-refund coins and double-flag UPI refunds.
  const claim = await Order.updateOne(
    {
      _id: order._id,
      status: { $not: /❌|✅/ },
    },
    { $set: { status: statusLabel } }
  );
  if (claim.modifiedCount !== 1) {
    // Someone else already closed it — drop out, leave their work intact.
    return;
  }

  // Refund coins regardless of payment method — they were debited at checkout.
  // Idempotent: claim refund.coinsRefunded atomically before crediting. Two
  // racing cancels (admin + worker, retry, etc.) used to double-refund coins;
  // now the second one sees refund.coinsRefunded=true and skips.
  if (order.coinsUsed > 0 && order.userId && mongoose.Types.ObjectId.isValid(order.userId._id || order.userId)) {
    const userId = order.userId._id || order.userId;
    const refundClaim = await Order.updateOne(
      { _id: order._id, 'refund.coinsRefunded': { $ne: true } },
      { $set: { 'refund.coinsRefunded': true } }
    );
    if (refundClaim.modifiedCount === 1) {
      try { await User.findByIdAndUpdate(userId, { $inc: { coins: order.coinsUsed } }); }
      catch (e) { console.error('[cancel] coin refund failed:', e.message); }
    }
  }

  // Money refund — payment flows directly to the shop's UPI ID so the platform
  // can't push the money back. If the customer had already paid (paymentStatus
  // was Paid), flag refund.pending=true so the shop knows they owe a manual
  // UPI return. POP orders had no money in flight, so no flag is needed.
  const refundSet = {};
  if (order.paymentStatus === 'Paid' && order.paymentMethod === 'UPI') {
    refundSet['refund.pending'] = true;
    refundSet['refund.attemptedAt'] = new Date();
  }

  // Restore stockCount once if this order had already deducted stock (accepted online/parchi order)
  if (order.stockDeducted && !order.stockRestored) {
    const restoreClaim = await Order.updateOne(
      { _id: order._id, stockDeducted: true, stockRestored: { $ne: true } },
      { $set: { stockRestored: true } }
    );
    if (restoreClaim.modifiedCount === 1) {
      try {
        const shopIdObj = order.shopId?._id || order.shopId;
        const exactEntries = Array.isArray(order.stockDeductedItems) && order.stockDeductedItems.length > 0
          ? order.stockDeductedItems
          : null;
        if (exactEntries) {
          await adjustShopStockForItems(shopIdObj, [], +1, { exactEntries });
        } else {
          await adjustShopStockForItems(shopIdObj, order.items, +1);
        }
      } catch (stockErr) {
        console.error('[cancel] stock restore failed:', stockErr.message);
      }
    }
  }

  // Khata reversal: if the order was billed to Store Khata, auto-reverse the ledger debt
  if (order.paymentMethod === 'KHATA' && Number(order.khataAmount) > 0) {
    try {
      const cleanPhone = cleanIndianPhone(order.customerPhone || order.userId?.phone);
      const shopIdObj = order.shopId?._id || order.shopId;
      if (cleanPhone && shopIdObj) {
        const acc = await KhataAccount.findOne({ shopId: shopIdObj, customerPhone: cleanPhone });
        if (acc) {
          const revAmt = round2(Number(order.khataAmount));
          const prevBal = round2(acc.currentBalance);
          const newBal = Math.max(0, round2(prevBal - revAmt));
          acc.currentBalance = newBal;
          acc.totalCreditGiven = Math.max(0, round2(acc.totalCreditGiven - revAmt));
          acc.lastTransactionAt = new Date();
          await acc.save();

          await KhataTransaction.create({
            khataAccountId: acc._id,
            shopId: shopIdObj,
            userId: acc.userId || null,
            customerPhone: cleanPhone,
            type: 'MANUAL_CREDIT',
            amount: revAmt,
            balanceBefore: prevBal,
            balanceAfter: newBal,
            orderId: order._id,
            paymentMode: 'KHATA',
            verificationStatus: 'Confirmed',
            note: `Order #${shortId} Cancelled - Khata Reversed (-₹${revAmt})`,
            createdBy: 'shop',
            createdAt: new Date(),
          });
          notifyShopSSE(String(shopIdObj), 'refresh_khata');
          if (acc.userId) notifyUserSSE(String(acc.userId), 'refresh_khata');
        }
      }
    } catch (e) {
      console.error('[cancel] Khata reversal failed:', e.message);
    }
  }

  // statusHistory + refund flag piggyback on the local doc; status is already
  // set via the conditional update above. Use updateOne to avoid the full-doc
  // .save() race that would overwrite a shop-side accept that landed in between.
  await Order.updateOne(
    { _id: order._id },
    {
      $push: { statusHistory: { status: statusLabel, at: new Date() } },
      ...(Object.keys(refundSet).length ? { $set: refundSet } : {}),
    }
  );
  // Keep the in-memory copy in sync for callers that read order.status downstream.
  order.status = statusLabel;

  // Notify customer.
  const customerId = order.userId?._id || order.userId;
  if (customerId && mongoose.Types.ObjectId.isValid(customerId) && customerTitle) {
    try {
      await Notification.create({ userId: customerId, orderId: order._id, type: 'order_cancelled', title: customerTitle, message: customerMsg });
      await sendPushNotification(customerId, customerTitle, customerMsg);
    } catch (e) { console.error('[cancel] customer notify failed:', e.message); }
    notifyUserSSE(String(customerId), 'refresh_orders');
  }

  // Notify shop (optional — skip for shop-initiated cancel; they already know).
  const shopId = order.shopId?._id || order.shopId;
  if (shopId && shopTitle) {
    try {
      await Notification.create({ shopId, orderId: order._id, type: 'order_cancelled', title: shopTitle, message: shopMsg });
      await sendPushNotification(shopId, shopTitle, shopMsg);
    } catch (e) { console.error('[cancel] shop notify failed:', e.message); }
    notifyShopSSE(String(shopId), 'refresh_orders');
  }
}

// Thin wrapper kept for the escalation worker — preserves the original
// auto-cancel messaging so customers see "shop didn't respond" wording.
async function autoCancelOrder(order) {
  const shortId = order._id.toString().slice(-5).toUpperCase();
  return cancelOrderWithRefund(order, {
    statusLabel: 'Cancelled ❌ (shop unresponsive)',
    customerTitle: 'Order Cancelled ❌',
    customerMsg: `Order #${shortId} was auto-cancelled — the shop didn't respond. Refund is being processed.`,
    shopTitle: '⚠️ Order Auto-Cancelled',
    shopMsg: `Order #${shortId} was auto-cancelled — you didn't respond within 15 minutes.`,
  });
}

async function runEscalationScan() {
  try {
    const now = Date.now();
    const firstTierCutoff = new Date(now - ESCALATION_TIERS[0].afterMs);
    const maxAgeCutoff = new Date(now - ESCALATION_MAX_AGE_MS);

    const candidates = await Order.find({
      status: 'Pending',
      createdAt: { $lte: firstTierCutoff, $gte: maxAgeCutoff },
    })
      .populate('shopId', 'name phone')
      .populate('userId', 'name phone');

    for (const order of candidates) {
      const ageMs = now - new Date(order.createdAt).getTime();
      const currentTier = order.escalation?.tier || 0;

      for (const tier of ESCALATION_TIERS) {
        if (tier.tier <= currentTier) continue;
        if (ageMs < tier.afterMs) break;
        try {
          // Claim the tier atomically — only fire if the order is still
          // Pending AND no other worker beat us to this tier. Without this,
          // the previous `.save()` of the whole doc could overwrite a shop's
          // accept that landed in between, un-accepting the order.
          const claim = await Order.updateOne(
            { _id: order._id, status: 'Pending', 'escalation.tier': { $lt: tier.tier } },
            { $set: { escalation: { tier: tier.tier, lastFiredAt: new Date() } } }
          );
          if (claim.modifiedCount !== 1) break;
          await fireEscalationTier(order, tier);
          // If auto-cancel just ran, the order is no longer Pending — stop here.
          if (tier.tier === 3) break;
        } catch (e) {
          console.error(`[escalation] tier ${tier.tier} failed for order ${order._id}:`, e.message);
          break;
        }
      }
    }
  } catch (err) {
    console.error('[escalation] scan error:', err.message);
  }
}

// Kick off after Mongoose has had a moment to connect.
setTimeout(() => {
  console.log(`🚨 Escalation worker armed — scanning every ${ESCALATION_SCAN_INTERVAL_MS / 1000}s`);
  setInterval(runEscalationScan, ESCALATION_SCAN_INTERVAL_MS);
}, 10 * 1000);

// ==========================================
// 🎯 CAMPAIGNS API
// ==========================================
app.get("/campaigns", async (req, res) => {
  try {
    const campaigns = await Campaign.find({ isActive: true }).sort({ createdAt: -1 });
    res.json(campaigns);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post("/campaigns", requireAdmin, async (req, res) => {
  try {
    const campaign = new Campaign(req.body);
    await campaign.save();
    res.status(201).json(campaign);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete("/campaigns/:id", requireAdmin, async (req, res) => {
  try {
    await Campaign.findByIdAndDelete(req.params.id);
    res.json({ message: "Campaign deleted" });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ==========================================
// 🧮 DAY-CLOSE CASH REGISTER (Z-REPORT) & PETTY EXPENSES
// ==========================================
app.get("/shops/:shopId/cash-register/today", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const dateKey = getIstDateKey(req.query?.dateKey ? new Date(String(req.query.dateKey)) : new Date());
    const [session, todayKhataCollections] = await Promise.all([
      CashRegisterSession.findOne({ shopId: req.shop._id, dateKey }).lean(),
      getTodayKhataCollectionsForShop(req.shop._id, dateKey),
    ]);
    res.json({
      dateKey,
      session: session || null,
      todayKhataCollections,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/shops/:shopId/cash-register/history", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const sessions = await CashRegisterSession.find({ shopId: req.shop._id })
      .sort({ dateKey: -1 })
      .limit(30)
      .lean();
    res.json({ sessions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/shops/:shopId/cash-register/open", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const dateKey = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.dateKey || ''))
      ? String(req.body.dateKey)
      : getIstDateKey();
    const openingCash = Math.max(0, round2(Number(req.body?.openingCash) || 0));
    const openedByCashier = String(req.body?.cashierName || 'Owner').trim().slice(0, 60) || 'Owner';

    let session = await CashRegisterSession.findOne({ shopId: req.shop._id, dateKey });
    if (!session) {
      session = await CashRegisterSession.create({
        shopId: req.shop._id,
        dateKey,
        status: 'OPEN',
        openingCash,
        openedAt: new Date(),
        openedByCashier,
      });
    } else {
      session.openingCash = openingCash;
      if (session.status === 'CLOSED') {
        session.status = 'OPEN';
      }
      await session.save();
    }
    const todayKhataCollections = await getTodayKhataCollectionsForShop(req.shop._id, dateKey);
    res.json({ success: true, session, todayKhataCollections });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/shops/:shopId/cash-register/expense", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const dateKey = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.dateKey || ''))
      ? String(req.body.dateKey)
      : getIstDateKey();
    const title = String(req.body?.title || '').trim().slice(0, 100);
    const category = String(req.body?.category || 'Misc').trim().slice(0, 40) || 'Misc';
    const amount = round2(Number(req.body?.amount));
    const paymentMode = String(req.body?.paymentMode || 'CASH').toUpperCase() === 'UPI' ? 'UPI' : 'CASH';
    const createdByCashier = String(req.body?.cashierName || 'Owner').trim().slice(0, 60) || 'Owner';
    const clientMutationId = String(req.body?.clientMutationId || '').trim().slice(0, 80);

    if (!title) return res.status(400).json({ error: "Expense title is required." });
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: "Expense amount must be greater than ₹0." });
    }

    let session = await CashRegisterSession.findOne({ shopId: req.shop._id, dateKey });
    if (!session) {
      session = await CashRegisterSession.create({
        shopId: req.shop._id,
        dateKey,
        status: 'OPEN',
        openingCash: 0,
        openedAt: new Date(),
        openedByCashier: createdByCashier,
      });
    }
    if (session.status === 'CLOSED') {
      return res.status(400).json({ error: "Today's cash register is already closed. Reopen it to add expenses." });
    }

    if (clientMutationId && (session.expenses || []).some(e => e.clientMutationId === clientMutationId)) {
      return res.json({ success: true, duplicate: true, session });
    }

    session.expenses.unshift({
      title,
      category,
      amount,
      paymentMode,
      createdByCashier,
      clientMutationId,
      createdAt: new Date(),
    });
    await session.save();
    res.json({ success: true, session });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/shops/:shopId/cash-register/expense/:expenseId", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const dateKey = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query?.dateKey || ''))
      ? String(req.query.dateKey)
      : getIstDateKey();
    const session = await CashRegisterSession.findOne({ shopId: req.shop._id, dateKey });
    if (!session) return res.status(404).json({ error: "Register session not found." });
    if (session.status === 'CLOSED') {
      return res.status(400).json({ error: "Reopen register before editing expenses." });
    }
    session.expenses = (session.expenses || []).filter(e => String(e._id) !== String(req.params.expenseId));
    await session.save();
    res.json({ success: true, session });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/shops/:shopId/cash-register/close", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const dateKey = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.dateKey || ''))
      ? String(req.body.dateKey)
      : getIstDateKey();
    const actualClosingCash = Math.max(0, round2(Number(req.body?.actualClosingCash) || 0));
    const expectedCash = round2(Number(req.body?.expectedCash) || 0);
    const notes = String(req.body?.notes || '').trim().slice(0, 300);
    const closedByCashier = String(req.body?.cashierName || 'Owner').trim().slice(0, 60) || 'Owner';
    const closingSummary = req.body?.closingSummary || null;

    let session = await CashRegisterSession.findOne({ shopId: req.shop._id, dateKey });
    if (!session) {
      session = await CashRegisterSession.create({
        shopId: req.shop._id,
        dateKey,
        status: 'OPEN',
        openingCash: Math.max(0, round2(Number(req.body?.openingCash) || 0)),
        openedByCashier: closedByCashier,
      });
    }

    session.status = 'CLOSED';
    session.closedAt = new Date();
    session.closedByCashier = closedByCashier;
    session.actualClosingCash = actualClosingCash;
    session.expectedCash = expectedCash;
    session.cashVariance = round2(actualClosingCash - expectedCash);
    session.notes = notes;
    if (closingSummary) session.closingSummary = closingSummary;
    await session.save();

    res.json({ success: true, session });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/shops/:shopId/cash-register/reopen", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const dateKey = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.dateKey || ''))
      ? String(req.body.dateKey)
      : getIstDateKey();
    const session = await CashRegisterSession.findOne({ shopId: req.shop._id, dateKey });
    if (!session) return res.status(404).json({ error: "Register session not found." });
    session.status = 'OPEN';
    await session.save();
    res.json({ success: true, session });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 👥 CASHIER / STAFF PINs & OWNER CONTROLS
// ==========================================
const serializePosStaffList = (shopDoc) => {
  return (shopDoc?.posStaff || []).map(s => ({
    _id: String(s._id),
    name: s.name,
    role: s.role || 'CASHIER',
    pinHash: s.pinHash || '',
    hasPin: Boolean(s.pinHash),
    maxDiscountAmount: Number(s.maxDiscountAmount ?? 100),
    canEditPrice: Boolean(s.canEditPrice),
    canVoidOrReturn: Boolean(s.canVoidOrReturn),
    canViewProfit: Boolean(s.canViewProfit),
    canCloseRegister: Boolean(s.canCloseRegister),
    isActive: s.isActive !== false,
  }));
};

app.get("/shops/:shopId/pos-staff", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const shop = await Shop.findById(req.params.shopId)
      .select('posStaff +ownerPosPinHash +posStaff.pinHash posInvoiceConfig')
      .lean();
    if (!shop) return res.status(404).json({ error: "Shop not found." });
    res.json({
      ownerPinSet: Boolean(shop.ownerPosPinHash),
      ownerPosPinHash: shop.ownerPosPinHash || '',
      posStaff: serializePosStaffList(shop),
      posInvoiceConfig: shop.posInvoiceConfig || { prefix: 'INV', fyCode: getIndianFyCode(), nextSeq: 1 },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/shops/:shopId/pos-staff/owner-pin", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const newPin = String(req.body?.pin || '').trim();
    const currentPin = String(req.body?.currentPin || '').trim();
    const shop = await Shop.findById(req.params.shopId).select('+ownerPosPinHash');
    if (!shop) return res.status(404).json({ error: "Shop not found." });

    if (shop.ownerPosPinHash) {
      if (!currentPin || hashPosPin(shop._id, currentPin) !== shop.ownerPosPinHash) {
        return res.status(403).json({ error: "Current Owner PIN is incorrect." });
      }
    }

    if (!newPin) {
      // Clear owner PIN if empty string passed after verifying currentPin
      shop.ownerPosPinHash = '';
    } else {
      if (!/^\d{4,6}$/.test(newPin)) {
        return res.status(400).json({ error: "Owner PIN must be 4 to 6 digits." });
      }
      shop.ownerPosPinHash = hashPosPin(shop._id, newPin);
    }
    await shop.save();
    res.json({
      success: true,
      ownerPinSet: Boolean(shop.ownerPosPinHash),
      ownerPosPinHash: shop.ownerPosPinHash || '',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/shops/:shopId/pos-staff", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const name = String(req.body?.name || '').trim().slice(0, 60);
    const pin = String(req.body?.pin || '').trim();
    const role = String(req.body?.role || 'CASHIER').toUpperCase() === 'MANAGER' ? 'MANAGER' : 'CASHIER';
    if (!name) return res.status(400).json({ error: "Staff name is required." });
    if (!/^\d{4,6}$/.test(pin)) return res.status(400).json({ error: "Staff PIN must be 4 to 6 digits." });

    const shop = await Shop.findById(req.params.shopId).select('posStaff +ownerPosPinHash +posStaff.pinHash');
    if (!shop) return res.status(404).json({ error: "Shop not found." });

    if (shop.ownerPosPinHash) {
      const ownerPin = String(req.body?.ownerPin || '').trim();
      if (!ownerPin || hashPosPin(shop._id, ownerPin) !== shop.ownerPosPinHash) {
        return res.status(403).json({ error: "Valid Owner PIN is required to add staff." });
      }
    }

    const pinHash = hashPosPin(shop._id, pin);
    if ((shop.posStaff || []).some(s => s.pinHash === pinHash)) {
      return res.status(400).json({ error: "This PIN is already used by another staff member." });
    }

    shop.posStaff.push({
      name,
      role,
      pinHash,
      maxDiscountAmount: Math.max(0, round2(Number(req.body?.maxDiscountAmount ?? (role === 'MANAGER' ? 500 : 100)))),
      canEditPrice: Boolean(req.body?.canEditPrice ?? (role === 'MANAGER')),
      canVoidOrReturn: Boolean(req.body?.canVoidOrReturn ?? (role === 'MANAGER')),
      canViewProfit: Boolean(req.body?.canViewProfit ?? false),
      canCloseRegister: Boolean(req.body?.canCloseRegister ?? (role === 'MANAGER')),
      isActive: true,
    });
    shop.markModified('posStaff');
    await shop.save();

    res.json({ success: true, posStaff: serializePosStaffList(shop) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch("/shops/:shopId/pos-staff/:staffId", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const shop = await Shop.findById(req.params.shopId).select('posStaff +ownerPosPinHash +posStaff.pinHash');
    if (!shop) return res.status(404).json({ error: "Shop not found." });

    if (shop.ownerPosPinHash) {
      const ownerPin = String(req.body?.ownerPin || '').trim();
      if (!ownerPin || hashPosPin(shop._id, ownerPin) !== shop.ownerPosPinHash) {
        return res.status(403).json({ error: "Valid Owner PIN is required to modify staff." });
      }
    }

    const idx = (shop.posStaff || []).findIndex(s => String(s._id) === String(req.params.staffId));
    if (idx === -1) return res.status(404).json({ error: "Staff member not found." });

    const s = shop.posStaff[idx];
    if (req.body?.name) s.name = String(req.body.name).trim().slice(0, 60);
    if (req.body?.role) s.role = String(req.body.role).toUpperCase() === 'MANAGER' ? 'MANAGER' : 'CASHIER';
    if (req.body?.pin) {
      const pin = String(req.body.pin).trim();
      if (!/^\d{4,6}$/.test(pin)) return res.status(400).json({ error: "PIN must be 4 to 6 digits." });
      s.pinHash = hashPosPin(shop._id, pin);
    }
    if (req.body?.maxDiscountAmount !== undefined) s.maxDiscountAmount = Math.max(0, round2(Number(req.body.maxDiscountAmount) || 0));
    if (req.body?.canEditPrice !== undefined) s.canEditPrice = Boolean(req.body.canEditPrice);
    if (req.body?.canVoidOrReturn !== undefined) s.canVoidOrReturn = Boolean(req.body.canVoidOrReturn);
    if (req.body?.canViewProfit !== undefined) s.canViewProfit = Boolean(req.body.canViewProfit);
    if (req.body?.canCloseRegister !== undefined) s.canCloseRegister = Boolean(req.body.canCloseRegister);
    if (req.body?.isActive !== undefined) s.isActive = Boolean(req.body.isActive);

    shop.markModified('posStaff');
    await shop.save();
    res.json({ success: true, posStaff: serializePosStaffList(shop) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/shops/:shopId/pos-staff/:staffId", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const shop = await Shop.findById(req.params.shopId).select('posStaff +ownerPosPinHash +posStaff.pinHash');
    if (!shop) return res.status(404).json({ error: "Shop not found." });

    if (shop.ownerPosPinHash) {
      const ownerPin = String(req.query?.ownerPin || req.body?.ownerPin || '').trim();
      if (!ownerPin || hashPosPin(shop._id, ownerPin) !== shop.ownerPosPinHash) {
        return res.status(403).json({ error: "Valid Owner PIN is required to remove staff." });
      }
    }

    shop.posStaff = (shop.posStaff || []).filter(s => String(s._id) !== String(req.params.staffId));
    shop.markModified('posStaff');
    await shop.save();
    res.json({ success: true, posStaff: serializePosStaffList(shop) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 🚚 WHOLESALER SUPPLIERS & PURCHASE STOCK-IN ROUTES (Phase 4A)
// ==========================================
app.get("/shops/:shopId/suppliers", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const [suppliers, recentPayments] = await Promise.all([
      Supplier.find({ shopId: req.shop._id, isActive: { $ne: false } })
        .sort({ currentBalance: -1, name: 1 })
        .lean(),
      SupplierPayment.find({ shopId: req.shop._id })
        .sort({ createdAt: -1 })
        .limit(40)
        .lean(),
    ]);
    const totalPayable = round2(suppliers.reduce((s, sp) => s + (Number(sp.currentBalance) || 0), 0));
    res.json({ suppliers, recentPayments, totalPayable });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/shops/:shopId/suppliers", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const name = String(req.body?.name || '').trim().slice(0, 100);
    if (!name) return res.status(400).json({ error: "Supplier name is required." });
    const cleanPhone = cleanIndianPhone(req.body?.phone);
    const openingDue = Math.max(0, round2(Number(req.body?.openingBalance) || 0));

    const supplier = await Supplier.create({
      shopId: req.shop._id,
      name,
      phone: validatePhone(cleanPhone) ? cleanPhone : String(req.body?.phone || '').trim().slice(0, 20),
      gstin: String(req.body?.gstin || '').trim().toUpperCase().slice(0, 20),
      address: String(req.body?.address || '').trim().slice(0, 200),
      notes: String(req.body?.notes || '').trim().slice(0, 250),
      totalPurchased: openingDue,
      currentBalance: openingDue,
    });
    res.json({ success: true, supplier });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch("/shops/:shopId/suppliers/:supplierId", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const supplier = await Supplier.findOne({ _id: req.params.supplierId, shopId: req.shop._id });
    if (!supplier) return res.status(404).json({ error: "Supplier not found." });
    if (req.body?.name !== undefined) {
      const n = String(req.body.name || '').trim().slice(0, 100);
      if (!n) return res.status(400).json({ error: "Supplier name cannot be empty." });
      supplier.name = n;
    }
    if (req.body?.phone !== undefined) supplier.phone = String(req.body.phone || '').trim().slice(0, 20);
    if (req.body?.gstin !== undefined) supplier.gstin = String(req.body.gstin || '').trim().toUpperCase().slice(0, 20);
    if (req.body?.address !== undefined) supplier.address = String(req.body.address || '').trim().slice(0, 200);
    if (req.body?.notes !== undefined) supplier.notes = String(req.body.notes || '').trim().slice(0, 250);
    await supplier.save();
    res.json({ success: true, supplier });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/shops/:shopId/suppliers/:supplierId", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const supplier = await Supplier.findOne({ _id: req.params.supplierId, shopId: req.shop._id });
    if (!supplier) return res.status(404).json({ error: "Supplier not found." });
    if (round2(supplier.currentBalance) > 0) {
      return res.status(400).json({ error: `Clear pending ₹${supplier.currentBalance} supplier balance before removing.` });
    }
    supplier.isActive = false;
    await supplier.save();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/shops/:shopId/suppliers/:supplierId/pay", requireShop, async (req, res) => {
  const clientMutationId = String(req.body?.clientMutationId || '').trim().slice(0, 80);
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    if (clientMutationId) {
      const dup = await SupplierPayment.findOne({ shopId: req.shop._id, clientMutationId }).lean();
      if (dup) {
        const sup = await Supplier.findById(dup.supplierId).lean();
        return res.json({ success: true, duplicate: true, payment: dup, supplier: sup });
      }
    }
    const supplier = await Supplier.findOne({ _id: req.params.supplierId, shopId: req.shop._id });
    if (!supplier) return res.status(404).json({ error: "Supplier not found." });
    const payAmt = round2(Number(req.body?.amount));
    if (!Number.isFinite(payAmt) || payAmt <= 0) {
      return res.status(400).json({ error: "Enter valid payment amount > ₹0." });
    }
    const paymentMode = String(req.body?.paymentMode || 'CASH').toUpperCase() === 'UPI' ? 'UPI' : 'CASH';
    const createdByCashier = String(req.body?.cashierName || 'Owner').trim().slice(0, 60) || 'Owner';
    const note = String(req.body?.note || '').trim().slice(0, 180);

    const prevBal = round2(supplier.currentBalance);
    const effectivePay = prevBal > 0 ? Math.min(prevBal, payAmt) : payAmt;
    supplier.totalPaid = round2((supplier.totalPaid || 0) + effectivePay);
    supplier.currentBalance = Math.max(0, round2(prevBal - effectivePay));
    await supplier.save();

    const payment = await SupplierPayment.create({
      shopId: req.shop._id,
      supplierId: supplier._id,
      supplierName: supplier.name,
      amount: effectivePay,
      paymentMode,
      note: note || `Paid to ${supplier.name} (${paymentMode})`,
      createdByCashier,
      ...(clientMutationId ? { clientMutationId } : {}),
    });

    res.json({ success: true, supplier, payment });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/shops/:shopId/purchases", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const invoices = await PurchaseInvoice.find({ shopId: req.shop._id })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    res.json({ invoices });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/shops/:shopId/purchases", requireShop, async (req, res) => {
  const clientMutationId = String(req.body?.clientMutationId || '').trim().slice(0, 80);
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    if (clientMutationId) {
      const existingInv = await PurchaseInvoice.findOne({ shopId: req.shop._id, clientMutationId }).lean();
      if (existingInv) {
        const sup = existingInv.supplierId ? await Supplier.findById(existingInv.supplierId).lean() : null;
        return res.json({ success: true, duplicate: true, invoice: existingInv, supplier: sup, inventoryUpdates: [] });
      }
    }

    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
    if (rawItems.length === 0) {
      return res.status(400).json({ error: "Add at least one item to stock in." });
    }

    const shop = await Shop.findById(req.params.shopId);
    if (!shop) return res.status(404).json({ error: "Shop not found." });

    let supplier = null;
    if (req.body?.supplierId && mongoose.isValidObjectId(req.body.supplierId)) {
      supplier = await Supplier.findOne({ _id: req.body.supplierId, shopId: shop._id });
    }

    const invMap = new Map();
    for (let i = 0; i < (shop.inventory || []).length; i++) {
      const pid = shop.inventory[i]?.product ? shop.inventory[i].product.toString() : '';
      if (pid) invMap.set(pid, i);
    }
    const localMap = new Map();
    for (let i = 0; i < (shop.localBarcodeCatalog || []).length; i++) {
      const lb = shop.localBarcodeCatalog[i];
      if (lb?._id) localMap.set(lb._id.toString(), i);
      if (lb?.barcode) localMap.set(`bc::${String(lb.barcode).trim().toLowerCase()}`, i);
    }

    const verifiedItems = [];
    const inventoryUpdates = [];
    let subtotal = 0;
    let shopDirty = false;
    let localDirty = false;

    for (const line of rawItems) {
      if (!line) continue;
      const qty = Math.max(0.01, round3(Number(line.qty) || 0));
      if (!Number.isFinite(qty) || qty <= 0) continue;

      const costVal = Math.max(0, round2(Number(line.purchasePrice) || 0));
      const sellVal = Number(line.sellingPrice) > 0 ? round2(Number(line.sellingPrice)) : 0;
      const mrpVal = Number(line.mrp) > 0 ? round2(Number(line.mrp)) : 0;
      let expiryVal = null;
      if (line.expiryDate) {
        const d = new Date(line.expiryDate);
        if (!Number.isNaN(d.getTime())) expiryVal = d;
      }

      const rawPid = String(line.productId || '').trim();
      const rawBc = String(line.barcode || '').trim().toLowerCase();
      const lineTotal = round2(qty * costVal);
      subtotal = round2(subtotal + lineTotal);

      let updatedItemMeta = null;

      // 1. Check Shop Local Barcode Catalog first if marked local or matched by barcode
      let localIdx = localMap.get(rawPid);
      if (localIdx === undefined && rawBc) localIdx = localMap.get(`bc::${rawBc}`);

      if (localIdx !== undefined && shop.localBarcodeCatalog[localIdx]) {
        const lb = shop.localBarcodeCatalog[localIdx];
        const nextStock = round3((Number(lb.stockCount) || 0) + qty);
        lb.stockCount = nextStock;
        lb.inStock = nextStock > 0 ? true : lb.inStock;
        if (costVal > 0) lb.purchasePrice = costVal;
        if (sellVal > 0) lb.sellingPrice = sellVal;
        if (expiryVal) lb.expiryDate = expiryVal;
        localDirty = true;
        updatedItemMeta = {
          productId: String(lb._id),
          isLocalBarcodeItem: true,
          stockCount: nextStock,
          inStock: lb.inStock !== false,
          purchasePrice: Number(lb.purchasePrice || costVal),
          sellingPrice: Number(lb.sellingPrice || sellVal),
          expiryDate: lb.expiryDate || null,
        };
      } else if (mongoose.isValidObjectId(rawPid)) {
        if (invMap.has(rawPid)) {
          const idx = invMap.get(rawPid);
          const entry = shop.inventory[idx];
          const nextStock = round3((Number(entry.stockCount) || 0) + qty);
          entry.stockCount = nextStock;
          if (nextStock > 0) entry.inStock = true;
          if (costVal > 0) entry.purchasePrice = costVal;
          if (sellVal > 0) entry.sellingPrice = sellVal;
          if (expiryVal) entry.expiryDate = expiryVal;
          shopDirty = true;
          updatedItemMeta = {
            productId: rawPid,
            isLocalBarcodeItem: false,
            stockCount: nextStock,
            inStock: entry.inStock !== false,
            purchasePrice: Number(entry.purchasePrice || costVal),
            sellingPrice: Number(entry.sellingPrice || sellVal),
            expiryDate: entry.expiryDate || null,
          };
        } else {
          // MasterProduct exists in catalog, auto-add to shop inventory!
          const masterProd = await MasterProduct.findById(rawPid).select('mrp').lean();
          if (masterProd) {
            const initSell = sellVal > 0 ? sellVal : Math.max(costVal, Number(masterProd.mrp || 0));
            const newIdx = shop.inventory.length;
            shop.inventory.push({
              product: rawPid,
              sellingPrice: initSell,
              purchasePrice: costVal,
              stockCount: qty,
              minStockLevel: 5,
              expiryDate: expiryVal,
              inStock: true,
              isFeatured: false,
              featuredRank: 999,
            });
            invMap.set(rawPid, newIdx);
            shopDirty = true;
            updatedItemMeta = {
              productId: rawPid,
              isLocalBarcodeItem: false,
              addedToShop: true,
              stockCount: qty,
              inStock: true,
              purchasePrice: costVal,
              sellingPrice: initSell,
              expiryDate: expiryVal,
            };
          }
        }
      }

      if (updatedItemMeta) inventoryUpdates.push(updatedItemMeta);

      verifiedItems.push({
        productId: updatedItemMeta?.productId || rawPid,
        isLocalBarcodeItem: Boolean(updatedItemMeta?.isLocalBarcodeItem || line.isLocalBarcodeItem),
        name: String(line.name || 'Item').trim().slice(0, 140),
        qnty: String(line.qnty || '').trim().slice(0, 40),
        barcode: String(line.barcode || '').trim().slice(0, 60),
        qty,
        purchasePrice: costVal,
        sellingPrice: sellVal || Number(updatedItemMeta?.sellingPrice || 0),
        mrp: mrpVal,
        expiryDate: expiryVal,
        lineTotal,
      });
    }

    if (verifiedItems.length === 0) {
      return res.status(400).json({ error: "No valid items in purchase entry." });
    }

    if (shopDirty) shop.markModified('inventory');
    if (localDirty) shop.markModified('localBarcodeCatalog');
    if (shopDirty || localDirty) {
      await shop.save();
      invalidateShopLeanMenuCache(shop._id);
    }

    const discountAmount = Math.max(0, Math.min(subtotal, round2(Number(req.body?.discountAmount) || 0)));
    const totalAmount = Math.max(0, round2(subtotal - discountAmount));
    const rawPayMode = String(req.body?.paymentMode || 'CASH').toUpperCase();
    const paymentMode = ['CASH', 'UPI', 'CREDIT'].includes(rawPayMode) ? rawPayMode : 'CASH';
    let paidAmount = paymentMode === 'CREDIT'
      ? Math.max(0, Math.min(totalAmount, round2(Number(req.body?.paidAmount) || 0)))
      : totalAmount;
    if (paymentMode !== 'CREDIT' && req.body?.paidAmount !== undefined) {
      paidAmount = Math.max(0, Math.min(totalAmount, round2(Number(req.body.paidAmount) || 0)));
    }
    const balanceAdded = Math.max(0, round2(totalAmount - paidAmount));

    const fyCode = getIndianFyCode();
    const invNoInput = String(req.body?.invoiceNumber || '').trim().slice(0, 60);
    const invoiceNumber = invNoInput || `PUR/${fyCode}/${String(Date.now()).slice(-5)}`;
    const parsedInvDate = req.body?.invoiceDate ? new Date(req.body.invoiceDate) : new Date();
    const invoiceDate = !Number.isNaN(parsedInvDate.getTime()) ? parsedInvDate : new Date();

    if (supplier) {
      supplier.totalPurchased = round2((supplier.totalPurchased || 0) + totalAmount);
      supplier.totalPaid = round2((supplier.totalPaid || 0) + paidAmount);
      supplier.currentBalance = round2((supplier.currentBalance || 0) + balanceAdded);
      supplier.lastInvoiceAt = invoiceDate;
      await supplier.save();
    }

    const invoice = await PurchaseInvoice.create({
      shopId: shop._id,
      supplierId: supplier ? supplier._id : null,
      supplierName: supplier ? supplier.name : (String(req.body?.supplierName || 'Cash / Walk-in Distributor').trim().slice(0, 100) || 'Cash / Walk-in Distributor'),
      supplierPhone: supplier ? supplier.phone : String(req.body?.supplierPhone || '').trim().slice(0, 20),
      invoiceNumber,
      invoiceDate,
      items: verifiedItems,
      subtotal,
      discountAmount,
      totalAmount,
      paidAmount,
      balanceAdded,
      paymentMode,
      notes: String(req.body?.notes || '').trim().slice(0, 250),
      createdByCashier: String(req.body?.cashierName || 'Owner').trim().slice(0, 60) || 'Owner',
      ...(clientMutationId ? { clientMutationId } : {}),
    });

    notifyShopSSE(String(shop._id), 'refresh_orders');
    res.json({ success: true, invoice, supplier, inventoryUpdates });
  } catch (err) {
    if (err && err.code === 11000 && clientMutationId) {
      try {
        const existingInv = await PurchaseInvoice.findOne({ shopId: req.shop._id, clientMutationId }).lean();
        if (existingInv) {
          return res.json({ success: true, duplicate: true, invoice: existingInv, supplier: null, inventoryUpdates: [] });
        }
      } catch { /* fall through */ }
    }
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 📊 OWNER & CA REPORTS / GSTR-1 / DEAD STOCK ANALYTICS (Phase 4B)
// ==========================================
app.get("/shops/:shopId/reports/overview", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const nowKey = getIstDateKey();
    const defaultFrom = `${nowKey.slice(0, 7)}-01`;
    const fromKey = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query?.from || '')) ? String(req.query.from) : defaultFrom;
    const toKey = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query?.to || '')) ? String(req.query.to) : nowKey;
    const sourceFilter = String(req.query?.source || 'BOTH').toUpperCase();

    const { start } = getIstDateKeyBounds(fromKey);
    const { end } = getIstDateKeyBounds(toKey);

    const orderQuery = {
      shopId: req.shop._id,
      createdAt: { $gte: start, $lte: end },
      status: { $not: /cancel|reject|void/i },
      'posReturn.status': { $ne: 'void' },
    };
    if (sourceFilter === 'POS') orderQuery.orderSource = 'POS';
    else if (sourceFilter === 'ONLINE') orderQuery.orderSource = { $ne: 'POS' };

    const lookback45Start = new Date(Math.min(start.getTime(), Date.now() - 45 * 24 * 60 * 60 * 1000));
    const needExtraDeadStockScan = lookback45Start < start;

    const [orders, purchases, registers, shopDoc, archivedMonths, priorSales45] = await Promise.all([
      Order.find(orderQuery)
        .populate('userId', 'name phone')
        .sort({ createdAt: -1 })
        .lean(),
      PurchaseInvoice.find({
        shopId: req.shop._id,
        invoiceDate: { $gte: start, $lte: end },
      }).sort({ invoiceDate: -1 }).lean(),
      CashRegisterSession.find({
        shopId: req.shop._id,
        dateKey: { $gte: fromKey, $lte: toKey },
      }).sort({ dateKey: -1 }).lean(),
      Shop.findById(req.shop._id)
        .select('name gst gstBillingMode inventoryMode inventory.product inventory.sellingPrice inventory.purchasePrice inventory.stockCount inventory.inStock inventory.gstRate inventory.hsnCode localBarcodeCatalog')
        .populate('inventory.product', 'name brand category subCategory qnty mrp gstRate hsnCode')
        .lean(),
      MonthlyShopStats.find({
        shopId: req.shop._id,
        monthKey: { $gte: fromKey.slice(0, 7), $lte: toKey.slice(0, 7) },
      }).sort({ monthKey: 1 }).lean(),
      needExtraDeadStockScan
        ? Order.find({
          shopId: req.shop._id,
          createdAt: { $gte: lookback45Start, $lt: start },
          status: { $not: /cancel|reject|void/i },
          'posReturn.status': { $ne: 'void' },
        }).select('items.productId').lean()
        : Promise.resolve([]),
    ]);

    const shopGstMode = shopDoc?.gstBillingMode || 'NONE';
    const shopGstin = shopDoc?.gst || '';

    // Build quick lookup from Shop inventory & MasterProduct for legacy/untagged orders
    const invMetaMap = new Map();
    for (const inv of (shopDoc?.inventory || [])) {
      if (!inv?.product?._id) continue;
      invMetaMap.set(String(inv.product._id), {
        name: inv.product.name || '',
        category: inv.product.category || '',
        subCategory: inv.product.subCategory || '',
        purchasePrice: Number(inv.purchasePrice) || 0,
        gstRate: inv.gstRate,
        masterGstRate: inv.product.gstRate,
        hsnCode: inv.hsnCode || inv.product.hsnCode || '',
      });
    }
    for (const lb of (shopDoc?.localBarcodeCatalog || [])) {
      if (!lb?._id) continue;
      invMetaMap.set(String(lb._id), {
        name: lb.name || '',
        category: lb.category || '',
        subCategory: '',
        purchasePrice: Number(lb.purchasePrice) || 0,
        gstRate: lb.gstRate,
        masterGstRate: null,
        hsnCode: lb.hsnCode || '',
      });
    }

    let totalSales = 0;
    let posSales = 0;
    let onlineSales = 0;
    let posCount = 0;
    let onlineCount = 0;
    let taxableTotal = 0;
    let cgstTotal = 0;
    let sgstTotal = 0;
    let gstTotal = 0;
    let estimatedProfit = 0;
    let costedSales = 0;

    const hsnMap = new Map();
    const slabMap = new Map();
    const itemSalesMap = new Map();
    const soldProductIds = new Set();
    const salesRows = [];

    for (const o of orders) {
      const grossAmt = Number(o.totalAmount) || 0;
      const retAmt = Math.max(0, Number(o.posReturn?.returnedAmount || 0));
      const netAmt = Math.max(0, round2(grossAmt - retAmt));
      const retFactor = grossAmt > 0 ? Math.max(0, netAmt / grossAmt) : 0;
      const isPos = o.orderSource === 'POS';

      totalSales = round2(totalSales + netAmt);
      if (isPos) {
        posSales = round2(posSales + netAmt);
        posCount += 1;
      } else {
        onlineSales = round2(onlineSales + netAmt);
        onlineCount += 1;
      }

      // Order-level profit
      let orderCost = Number(o.totalCost || 0);
      let orderCostedRev = Number(o.costedRevenue || 0);
      if (orderCost <= 0 && Array.isArray(o.items)) {
        let rawSub = 0;
        let rawC = 0;
        let rawCR = 0;
        for (const it of o.items) {
          const q = Number(it?.qty) || 1;
          const pr = Number(it?.price ?? it?.sellingPrice ?? 0);
          const pid = String(it?.productId || '');
          const meta = invMetaMap.get(pid);
          const cp = Number(it?.costPrice || meta?.purchasePrice || 0);
          rawSub += pr * q;
          if (cp > 0) {
            rawC += cp * q;
            rawCR += pr * q;
          }
        }
        if (rawC > 0) {
          const discR = rawSub > 0 ? Math.max(0, Math.min(1, grossAmt / rawSub)) : 1;
          orderCost = round2(rawC * retFactor);
          orderCostedRev = round2(rawCR * discR * retFactor);
        }
      }
      const orderProfit = orderCost > 0 ? round2(orderCostedRev - orderCost) : 0;
      if (orderCost > 0) {
        estimatedProfit = round2(estimatedProfit + orderProfit);
        costedSales = round2(costedSales + orderCostedRev);
      }

      // Order-level & Item-level GST + HSN + Item Performance
      const rawItems = Array.isArray(o.items) ? o.items : [];
      const orderGstResult = (o.gstSummary && o.gstSummary.enabled)
        ? o.gstSummary
        : computeInclusiveGstSummary(
          rawItems.map(it => {
            const pid = String(it?.productId || '');
            const meta = invMetaMap.get(pid);
            const gMeta = resolveItemGstMeta({
              itemGstRate: it?.gstRate ?? meta?.gstRate,
              itemHsnCode: it?.hsnCode || meta?.hsnCode,
              masterGstRate: meta?.masterGstRate,
              category: meta?.category || '',
              subCategory: meta?.subCategory || '',
              name: it?.name || '',
            });
            return { ...it, gstRate: gMeta.gstRate, hsnCode: gMeta.hsnCode };
          }),
          grossAmt,
          shopGstMode,
          shopGstin
        ).gstSummary;

      const orderTaxable = shopGstMode === 'REGULAR'
        ? round2((Number(orderGstResult?.taxableAmount ?? netAmt)) * (o.gstSummary?.enabled ? 1 : retFactor))
        : netAmt;
      const orderCgst = shopGstMode === 'REGULAR'
        ? round2((Number(orderGstResult?.cgstAmount || 0)) * (o.gstSummary?.enabled ? 1 : retFactor))
        : 0;
      const orderSgst = shopGstMode === 'REGULAR'
        ? round2((Number(orderGstResult?.sgstAmount || 0)) * (o.gstSummary?.enabled ? 1 : retFactor))
        : 0;
      const orderGstTotal = round2(orderCgst + orderSgst);

      taxableTotal = round2(taxableTotal + orderTaxable);
      cgstTotal = round2(cgstTotal + orderCgst);
      sgstTotal = round2(sgstTotal + orderSgst);
      gstTotal = round2(gstTotal + orderGstTotal);

      // Item aggregation (Sales performance + HSN breakdown)
      const itemGrossSum = rawItems.reduce((s, it) => s + ((Number(it?.price ?? it?.sellingPrice ?? 0)) * (Number(it?.qty) || 1)), 0);
      const itemNetFactor = itemGrossSum > 0 ? (netAmt / itemGrossSum) : 1;

      for (const it of rawItems) {
        if (!it) continue;
        const pid = String(it.productId || '');
        if (pid) soldProductIds.add(pid);
        const qty = Math.max(0, round3((Number(it.qty) || 1) * retFactor));
        if (qty <= 0) continue;

        const price = Number(it.price ?? it.sellingPrice ?? 0);
        const lineNet = round2(price * (Number(it.qty) || 1) * itemNetFactor);
        const meta = invMetaMap.get(pid);
        const gMeta = resolveItemGstMeta({
          itemGstRate: it.gstRate ?? meta?.gstRate,
          itemHsnCode: it.hsnCode || meta?.hsnCode,
          masterGstRate: meta?.masterGstRate,
          category: meta?.category || '',
          subCategory: meta?.subCategory || '',
          name: it.name || '',
        });

        const lineTaxable = shopGstMode === 'REGULAR' && gMeta.gstRate > 0
          ? round2(lineNet / (1 + gMeta.gstRate / 100))
          : lineNet;
        const lineTax = round2(lineNet - lineTaxable);
        const lineCgst = round2(lineTax / 2);
        const lineSgst = round2(lineTax - lineCgst);

        // HSN Map
        const hsnKey = `${gMeta.hsnCode || 'MISC'}::${gMeta.gstRate}`;
        const hsnRec = hsnMap.get(hsnKey) || {
          hsnCode: gMeta.hsnCode || 'MISC',
          gstRate: gMeta.gstRate,
          uqc: 'PCS',
          totalQty: 0,
          totalValue: 0,
          taxableValue: 0,
          cgstAmount: 0,
          sgstAmount: 0,
          totalTax: 0,
        };
        hsnRec.totalQty = round3(hsnRec.totalQty + qty);
        hsnRec.totalValue = round2(hsnRec.totalValue + lineNet);
        hsnRec.taxableValue = round2(hsnRec.taxableValue + lineTaxable);
        hsnRec.cgstAmount = round2(hsnRec.cgstAmount + lineCgst);
        hsnRec.sgstAmount = round2(hsnRec.sgstAmount + lineSgst);
        hsnRec.totalTax = round2(hsnRec.totalTax + lineTax);
        hsnMap.set(hsnKey, hsnRec);

        // Slab Map
        const slabRec = slabMap.get(gMeta.gstRate) || { rate: gMeta.gstRate, taxableValue: 0, cgstAmount: 0, sgstAmount: 0, totalTax: 0, totalValue: 0 };
        slabRec.totalValue = round2(slabRec.totalValue + lineNet);
        slabRec.taxableValue = round2(slabRec.taxableValue + lineTaxable);
        slabRec.cgstAmount = round2(slabRec.cgstAmount + lineCgst);
        slabRec.sgstAmount = round2(slabRec.sgstAmount + lineSgst);
        slabRec.totalTax = round2(slabRec.totalTax + lineTax);
        slabMap.set(gMeta.gstRate, slabRec);

        // Item Performance Map
        const itemKey = pid || String(it.name || 'Item').toLowerCase();
        const ipRec = itemSalesMap.get(itemKey) || {
          productId: pid,
          name: it.name || 'Item',
          qnty: it.qnty || '',
          category: meta?.category || '',
          qtySold: 0,
          revenue: 0,
          profit: 0,
          costedRevenue: 0,
        };
        ipRec.qtySold = round3(ipRec.qtySold + qty);
        ipRec.revenue = round2(ipRec.revenue + lineNet);
        const unitCost = Number(it.costPrice || meta?.purchasePrice || 0);
        if (unitCost > 0) {
          ipRec.costedRevenue = round2(ipRec.costedRevenue + lineNet);
          ipRec.profit = round2(ipRec.profit + (lineNet - round2(unitCost * qty)));
        }
        itemSalesMap.set(itemKey, ipRec);
      }

      salesRows.push({
        _id: o._id,
        date: getIstDateKey(o.createdAt),
        createdAt: o.createdAt,
        invoiceNumber: o.invoiceNumber || `#${String(o._id).slice(-5).toUpperCase()}`,
        orderSource: isPos ? 'POS' : 'ONLINE',
        customerName: o.customerName || o.userId?.name || 'Customer',
        customerPhone: o.customerPhone || o.userId?.phone || '',
        paymentMethod: o.paymentMethod || 'CASH',
        taxableAmount: orderTaxable,
        cgstAmount: orderCgst,
        sgstAmount: orderSgst,
        totalGstAmount: orderGstTotal,
        returnedAmount: retAmt,
        netTotal: netAmt,
        profit: orderProfit,
        itemsCount: rawItems.length,
        itemsSummary: rawItems.slice(0, 3).map(x => `${x.qty}x ${x.name}`).join(', ') + (rawItems.length > 3 ? ` +${rawItems.length - 3}` : ''),
      });
    }

    // Purchases & Expenses
    let totalPurchases = 0;
    const purchaseRows = purchases.map(p => {
      const amt = round2(p.totalAmount || 0);
      totalPurchases = round2(totalPurchases + amt);
      return {
        _id: p._id,
        date: getIstDateKey(p.invoiceDate || p.createdAt),
        invoiceNumber: p.invoiceNumber || 'PUR',
        supplierName: p.supplierName || 'Direct Wholesaler',
        paymentMode: p.paymentMode || 'CASH',
        totalAmount: amt,
        paidAmount: round2(p.paidAmount || 0),
        balanceAdded: round2(p.balanceAdded || 0),
        itemsCount: Array.isArray(p.items) ? p.items.length : 0,
      };
    });

    let totalExpenses = 0;
    const expenseRows = [];
    for (const reg of registers) {
      for (const ex of (reg.expenses || [])) {
        const amt = round2(ex.amount || 0);
        totalExpenses = round2(totalExpenses + amt);
        expenseRows.push({
          date: reg.dateKey,
          title: ex.title,
          category: ex.category || 'Misc',
          paymentMode: ex.paymentMode || 'CASH',
          amount: amt,
          createdByCashier: ex.createdByCashier || 'Owner',
        });
      }
    }

    // Dead Stock (items with stock/inStock that had 0 sales across at least the last 45 days)
    for (const po of (priorSales45 || [])) {
      for (const it of (po.items || [])) {
        if (it?.productId) soldProductIds.add(String(it.productId));
      }
    }
    const isStockMode = (shopDoc?.inventoryMode || 'manual') === 'stock_count';
    const deadStock = [];
    for (const inv of (shopDoc?.inventory || [])) {
      if (!inv?.product?._id) continue;
      const pid = String(inv.product._id);
      const stock = Number(inv.stockCount) || 0;
      if (isStockMode && stock <= 0) continue;
      if (!inv.inStock && stock <= 0) continue;
      if (soldProductIds.has(pid)) continue;
      const cost = Number(inv.purchasePrice) || 0;
      const sell = Number(inv.sellingPrice ?? inv.product.mrp ?? 0);
      const effectiveQty = stock > 0 ? stock : 1;
      deadStock.push({
        productId: pid,
        name: inv.product.name || '',
        category: inv.product.category || '',
        qnty: inv.product.qnty || '',
        stockCount: stock,
        isManualQty: stock <= 0,
        purchasePrice: cost,
        sellingPrice: sell,
        isSellEstimate: cost <= 0,
        lockedValue: round2((cost > 0 ? cost : sell) * effectiveQty),
      });
    }
    deadStock.sort((a, b) => b.lockedValue - a.lockedValue);

    const topItems = Array.from(itemSalesMap.values()).sort((a, b) => b.revenue - a.revenue);
    const hsnSummary = Array.from(hsnMap.values()).sort((a, b) => b.totalValue - a.totalValue);
    const taxRateSummary = Array.from(slabMap.values()).sort((a, b) => a.rate - b.rate);

    res.json({
      range: { from: fromKey, to: toKey, source: sourceFilter, deadStockSince: getIstDateKey(lookback45Start) },
      shopGst: { mode: shopGstMode, gstin: shopGstin, name: shopDoc?.name || '' },
      archivedMonths: archivedMonths || [],
      summary: {
        totalSales,
        posSales,
        onlineSales,
        billCount: salesRows.length,
        posCount,
        onlineCount,
        taxableTotal,
        cgstTotal,
        sgstTotal,
        gstTotal,
        estimatedProfit,
        costedSales,
        totalPurchases,
        totalExpenses,
        netOperatingProfit: round2(estimatedProfit - totalExpenses),
      },
      salesRows: salesRows.slice(0, 500),
      hsnSummary,
      taxRateSummary,
      topItems: topItems.slice(0, 100),
      deadStock: deadStock.slice(0, 100),
      purchaseRows: purchaseRows.slice(0, 200),
      expenseRows: expenseRows.slice(0, 200),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 💾 ARCHIVE-TO-PC & MONGODB STORAGE GUARD ROUTES (Phase 4C)
// ==========================================
function computeArchiveCutoff(olderThanMonths = 6) {
  const months = Math.max(3, Math.min(60, Math.round(Number(olderThanMonths) || 6)));
  const istNow = getIstDateObj(new Date());
  const y = istNow.getUTCFullYear();
  const m = istNow.getUTCMonth(); // 0..11
  const targetMonthIdx = y * 12 + m - months + 1;
  const cutYear = Math.floor(targetMonthIdx / 12);
  const cutMonth = ((targetMonthIdx % 12) + 12) % 12;
  const cutoffDateKey = `${cutYear}-${String(cutMonth + 1).padStart(2, '0')}-01`;
  const cutoffDate = new Date(`${cutoffDateKey}T00:00:00.000+05:30`);
  return { months, cutoffDateKey, cutoffDate };
}

function buildShopArchiveEligibilityQueries(shopId, olderThanMonths = 6) {
  const { months, cutoffDateKey, cutoffDate } = computeArchiveCutoff(olderThanMonths);
  const orderQuery = {
    shopId,
    createdAt: { $lt: cutoffDate },
    status: { $nin: ['Pending', 'Accepted', 'Packing', 'Ready', 'Out for Delivery'] },
    $nor: [{ paymentMethod: 'KHATA', paymentStatus: { $ne: 'Paid' } }],
  };
  const purchaseQuery = {
    shopId,
    invoiceDate: { $lt: cutoffDate },
    $or: [{ paymentMode: { $ne: 'CREDIT' } }, { balanceAdded: { $lte: 0 } }],
  };
  const registerQuery = {
    shopId,
    dateKey: { $lt: cutoffDateKey },
  };
  return { months, cutoffDateKey, cutoffDate, orderQuery, purchaseQuery, registerQuery };
}

app.get("/shops/:shopId/archive/preview", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const { months, cutoffDateKey, orderQuery, purchaseQuery, registerQuery } =
      buildShopArchiveEligibilityQueries(req.shop._id, req.query?.olderThanMonths);

    const [ordersCount, purchasesCount, registersCount, archivedMonths] = await Promise.all([
      Order.countDocuments(orderQuery),
      PurchaseInvoice.countDocuments(purchaseQuery),
      CashRegisterSession.countDocuments(registerQuery),
      MonthlyShopStats.find({ shopId: req.shop._id }).sort({ monthKey: -1 }).lean(),
    ]);

    const estimatedSavedKb = Math.round(ordersCount * 1.4 + purchasesCount * 1.2 + registersCount * 0.8);
    res.json({
      months,
      cutoffDateKey,
      ordersCount,
      purchasesCount,
      registersCount,
      totalRecords: ordersCount + purchasesCount + registersCount,
      estimatedSavedKb,
      archivedMonths,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/shops/:shopId/archive/export", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    const { months, cutoffDateKey, orderQuery, purchaseQuery, registerQuery } =
      buildShopArchiveEligibilityQueries(req.shop._id, req.query?.olderThanMonths);

    const [orders, purchases, registers] = await Promise.all([
      Order.find(orderQuery).sort({ createdAt: 1 }).limit(8000).lean(),
      PurchaseInvoice.find(purchaseQuery).sort({ invoiceDate: 1 }).limit(2500).lean(),
      CashRegisterSession.find(registerQuery).sort({ dateKey: 1 }).limit(1500).lean(),
    ]);

    res.json({
      exportedAt: new Date().toISOString(),
      shopId: String(req.shop._id),
      shopName: req.shop.name || 'Store',
      months,
      cutoffDateKey,
      counts: {
        orders: orders.length,
        purchases: purchases.length,
        registers: registers.length,
      },
      orders,
      purchases,
      registers,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/shops/:shopId/archive/prune", requireShop, async (req, res) => {
  try {
    if (req.shop._id.toString() !== req.params.shopId) {
      return res.status(403).json({ error: "Not your shop" });
    }
    if (req.body?.confirmExported !== true) {
      return res.status(400).json({ error: "Download and confirm your PC Archive backup before freeing database space." });
    }
    const { months, cutoffDateKey, orderQuery, purchaseQuery, registerQuery } =
      buildShopArchiveEligibilityQueries(req.shop._id, req.body?.olderThanMonths);

    const [orders, purchases, registers] = await Promise.all([
      Order.find(orderQuery).sort({ createdAt: 1 }).limit(8000).lean(),
      PurchaseInvoice.find(purchaseQuery).sort({ invoiceDate: 1 }).limit(2500).lean(),
      CashRegisterSession.find(registerQuery).sort({ dateKey: 1 }).limit(1500).lean(),
    ]);

    if (orders.length === 0 && purchases.length === 0 && registers.length === 0) {
      return res.json({
        success: true,
        deletedOrders: 0,
        deletedPurchases: 0,
        deletedRegisters: 0,
        rolledUpMonths: [],
      });
    }

    // Group stats by monthKey (YYYY-MM) BEFORE deleting any documents
    const monthBuckets = new Map();
    const getBucket = (mk) => {
      if (!monthBuckets.has(mk)) {
        monthBuckets.set(mk, {
          posSales: 0, onlineSales: 0, totalSales: 0,
          billCount: 0, posCount: 0, onlineCount: 0,
          taxableTotal: 0, cgstTotal: 0, sgstTotal: 0, gstTotal: 0,
          estimatedProfit: 0, totalPurchases: 0, totalExpenses: 0,
          archivedOrdersCount: 0, archivedPurchasesCount: 0, archivedRegistersCount: 0,
        });
      }
      return monthBuckets.get(mk);
    };

    const orderIds = [];
    for (const o of orders) {
      orderIds.push(o._id);
      const mk = getIstDateKey(o.createdAt).slice(0, 7);
      const b = getBucket(mk);
      b.archivedOrdersCount += 1;

      const isVoided = /cancel|reject|void/i.test(o.status || '') || o.posReturn?.status === 'void';
      if (!isVoided) {
        const net = Math.max(0, round2((Number(o.totalAmount) || 0) - (Number(o.posReturn?.returnedAmount) || 0)));
        const isPos = o.orderSource === 'POS';
        b.totalSales = round2(b.totalSales + net);
        b.billCount += 1;
        if (isPos) {
          b.posSales = round2(b.posSales + net);
          b.posCount += 1;
        } else {
          b.onlineSales = round2(b.onlineSales + net);
          b.onlineCount += 1;
        }
        if (o.gstSummary?.enabled && o.gstSummary.mode === 'REGULAR') {
          b.taxableTotal = round2(b.taxableTotal + (Number(o.gstSummary.taxableAmount) || 0));
          b.cgstTotal = round2(b.cgstTotal + (Number(o.gstSummary.cgstAmount) || 0));
          b.sgstTotal = round2(b.sgstTotal + (Number(o.gstSummary.sgstAmount) || 0));
          b.gstTotal = round2(b.gstTotal + (Number(o.gstSummary.totalGstAmount) || 0));
        } else {
          b.taxableTotal = round2(b.taxableTotal + net);
        }
        if (Number(o.totalCost) > 0) {
          b.estimatedProfit = round2(b.estimatedProfit + ((Number(o.costedRevenue) || 0) - Number(o.totalCost)));
        }
      }
    }

    const purchaseIds = [];
    for (const p of purchases) {
      purchaseIds.push(p._id);
      const mk = getIstDateKey(p.invoiceDate || p.createdAt).slice(0, 7);
      const b = getBucket(mk);
      b.archivedPurchasesCount += 1;
      b.totalPurchases = round2(b.totalPurchases + (Number(p.totalAmount) || 0));
    }

    const registerIds = [];
    for (const r of registers) {
      registerIds.push(r._id);
      const mk = String(r.dateKey || '').slice(0, 7) || getIstDateKey().slice(0, 7);
      const b = getBucket(mk);
      b.archivedRegistersCount += 1;
      for (const ex of (r.expenses || [])) {
        b.totalExpenses = round2(b.totalExpenses + (Number(ex.amount) || 0));
      }
    }

    // Persist MonthlyShopStats rollups first
    const rolledUpMonths = [];
    for (const [monthKey, incFields] of monthBuckets.entries()) {
      await MonthlyShopStats.updateOne(
        { shopId: req.shop._id, monthKey },
        { $inc: incFields, $set: { lastArchivedAt: new Date() } },
        { upsert: true }
      );
      rolledUpMonths.push(monthKey);
    }

    // Safely delete only the rolled-up settled records
    const [delOrd, delPur, delReg] = await Promise.all([
      orderIds.length > 0 ? Order.deleteMany({ _id: { $in: orderIds } }) : { deletedCount: 0 },
      purchaseIds.length > 0 ? PurchaseInvoice.deleteMany({ _id: { $in: purchaseIds } }) : { deletedCount: 0 },
      registerIds.length > 0 ? CashRegisterSession.deleteMany({ _id: { $in: registerIds } }) : { deletedCount: 0 },
    ]);

    res.json({
      success: true,
      cutoffDateKey,
      months,
      deletedOrders: delOrd.deletedCount || 0,
      deletedPurchases: delPur.deletedCount || 0,
      deletedRegisters: delReg.deletedCount || 0,
      rolledUpMonths: rolledUpMonths.sort(),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 🛡️ ADMIN MONGODB STORAGE HEALTH & CLEANUP (Phase 4C)
// ==========================================
app.get("/admin/storage-health", requireAdmin, async (req, res) => {
  try {
    const db = mongoose.connection.db;
    const dbStats = await db.stats().catch(() => ({}));

    const collectionTargets = [
      { key: 'orders', label: 'Orders & POS Bills', model: Order },
      { key: 'khatatransactions', label: 'Khata Transactions', model: KhataTransaction },
      { key: 'purchaseinvoices', label: 'Purchase Invoices', model: PurchaseInvoice },
      { key: 'cashregistersessions', label: 'Cash Register Sessions', model: CashRegisterSession },
      { key: 'shops', label: 'Shops & Inventory', model: Shop },
      { key: 'users', label: 'Customers / Users', model: User },
      { key: 'masterproducts', label: 'Master Catalog', model: MasterProduct },
      { key: 'ordermessages', label: 'Order Chat Messages', model: OrderMessage },
      { key: 'notifications', label: 'Push / Bell Notifications', model: Notification },
      { key: 'monthlyshopstats', label: 'Archived Monthly Summaries', model: MonthlyShopStats },
    ];

    const collections = await Promise.all(collectionTargets.map(async (c) => {
      const count = await c.model.estimatedDocumentCount().catch(() => 0);
      let dataSizeBytes = 0;
      let storageSizeBytes = 0;
      try {
        const cs = await db.command({ collStats: c.model.collection.collectionName });
        dataSizeBytes = Number(cs?.size || 0);
        storageSizeBytes = Number(cs?.storageSize || 0);
      } catch {
        dataSizeBytes = count * 1200;
      }
      return {
        key: c.key,
        label: c.label,
        count,
        dataSizeMb: Number((dataSizeBytes / (1024 * 1024)).toFixed(2)),
        storageSizeMb: Number((storageSizeBytes / (1024 * 1024)).toFixed(2)),
      };
    }));

    const topShopsAgg = await Order.aggregate([
      {
        $group: {
          _id: '$shopId',
          totalOrders: { $sum: 1 },
          posCount: { $sum: { $cond: [{ $eq: ['$orderSource', 'POS'] }, 1, 0] } },
          onlineCount: { $sum: { $cond: [{ $ne: ['$orderSource', 'POS'] }, 1, 0] } },
          oldestAt: { $min: '$createdAt' },
          newestAt: { $max: '$createdAt' },
        },
      },
      { $sort: { totalOrders: -1 } },
      { $limit: 15 },
    ]);

    const shopIds = topShopsAgg.map(x => x._id).filter(Boolean);
    const shopNames = await Shop.find({ _id: { $in: shopIds } }).select('name phone pincode').lean();
    const shopMap = new Map(shopNames.map(s => [String(s._id), s]));

    const heavyShops = topShopsAgg.map(row => {
      const s = shopMap.get(String(row._id)) || {};
      return {
        shopId: String(row._id || ''),
        shopName: s.name || 'Deleted / Unknown Shop',
        phone: s.phone || '',
        pincode: s.pincode || '',
        totalOrders: row.totalOrders,
        posCount: row.posCount,
        onlineCount: row.onlineCount,
        oldestAt: row.oldestAt,
        newestAt: row.newestAt,
      };
    });

    const msgCutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    const notifCutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const [staleMessagesCount, staleNotificationsCount] = await Promise.all([
      OrderMessage.countDocuments({ createdAt: { $lt: msgCutoff } }),
      Notification.countDocuments({ createdAt: { $lt: notifCutoff } }),
    ]);

    res.json({
      db: {
        dataSizeMb: Number(((dbStats?.dataSize || 0) / (1024 * 1024)).toFixed(2)),
        storageSizeMb: Number(((dbStats?.storageSize || 0) / (1024 * 1024)).toFixed(2)),
        indexSizeMb: Number(((dbStats?.indexSize || 0) / (1024 * 1024)).toFixed(2)),
        totalObjects: Number(dbStats?.objects || 0),
        freeTierLimitMb: 512,
      },
      collections,
      heavyShops,
      cleanupAvailable: {
        staleMessages90d: staleMessagesCount,
        staleNotifications30d: staleNotificationsCount,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/admin/storage-cleanup", requireAdmin, async (req, res) => {
  try {
    const msgCutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    const notifCutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const [delMsg, delNotif] = await Promise.all([
      OrderMessage.deleteMany({ createdAt: { $lt: msgCutoff } }),
      Notification.deleteMany({ createdAt: { $lt: notifCutoff } }),
    ]);

    res.json({
      success: true,
      deletedMessages: delMsg.deletedCount || 0,
      deletedNotifications: delNotif.deletedCount || 0,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 🚀 START SERVER
// ==========================================
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
});
