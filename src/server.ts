import express, { Request, Response, NextFunction } from "express";
import path from "path";
import crypto from "crypto";
import ApiRoute from "./routes";
import { errorHandler } from "./middlewares/errorHandler";
import { NotFound } from "./Errors";
import dotenv from "dotenv";
import cors from "cors";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import http from "http";
import { Server } from "socket.io";
import { connectDB } from './models/connection';
import { initSocket } from './services/socket/socketService';
import swaggerUi from 'swagger-ui-express';
import swaggerFile from './swagger-output.json';
import { initDomainHealthCron } from "./services/domainHealthCron";
import { initKashierSyncCron } from "./services/kashierSyncCron";
import { initPaymobSyncCron } from "./services/paymobSyncCron";
// import { initAuthHandoffCron } from "./services/authHandoffCron";
import { isAllowedOrigin } from "./utils/cors";
// import { initAbandonedCartCron } from "./services/abandonedCartCron";
// import { initOrderNotificationCron } from "./services/orderNotificationCron";

dotenv.config();

const app = express();
// Trust only the reverse proxy in front of us (default: 1 hop, e.g. nginx).
// `true` would trust any client-sent X-Forwarded-For, letting anyone spoof req.ip
// and bypass the IP rate limits. Override with TRUST_PROXY (e.g. 2 behind Cloudflare + nginx).
const trustProxyEnv = process.env.TRUST_PROXY;
app.set(
  "trust proxy",
  trustProxyEnv === undefined || trustProxyEnv === ""
    ? 1
    : /^\d+$/.test(trustProxyEnv)
      ? Number(trustProxyEnv)
      : trustProxyEnv === "false"
        ? false
        : trustProxyEnv
);
connectDB();
// initAbandonedCartCron();
// initOrderNotificationCron();
initDomainHealthCron();
// initKashierSyncCron();
initPaymobSyncCron();
// initAuthHandoffCron();

const httpServer = http.createServer(app);

// تهيئة Socket.IO مع غرف التتبع اللحظي ومتابعة المناديب والطلبات
const io = initSocket(httpServer);

// ========================= CORS =========================
// Rules:
// 1. Requests without an Origin header → always allowed.
// 2. Origins whose hostname ends with keeto.org → always allowed.
// 3. Other origins → allowed only if the hostname is a verified custom domain in restaurant_domains.
app.use(
  cors({
    origin: true,
    // origin: async (origin, callback) => {
    //   try {
    //     const allowed = await isAllowedOrigin(origin);
    //     callback(null, allowed);
    //   } catch (err) {
    //     callback(null, false);
    //   }
    // },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With", "Accept"],
    preflightContinue: false,
    optionsSuccessStatus: 204,
  })
);
// ========================================================

// إعدادات الحماية Helmet
app.use(
  helmet({
    crossOriginResourcePolicy: false,
  })
);

app.use(cookieParser());
app.use(express.json({ limit: "20mb" }));
app.use(express.urlencoded({ extended: true, limit: "20mb" }));

// إعداد المسارات الثابتة (Static Files مع التخزين المؤقت)
app.use("/uploads", express.static(path.join(__dirname, "../uploads"), {
  maxAge: "30d",
  immutable: true
}));
app.use(express.static(path.join(process.cwd(), "public")));

// اختبار عمل الـ API
app.get("/api", (req, res) => {
  res.json({ message: "API is working!" });
});

// الصفحة الرئيسية
app.get("/", (req, res) => {
  res.sendFile(path.join(process.cwd(), "public", "index.html"), (err) => {
    if (err) {
      res.status(200).send("<h1>Welcome to Keeto API</h1>");
    }
  });
});

/* ================= Swagger Docs ================= */
const docsEnabled =
  process.env.NODE_ENV !== 'production' || process.env.ENABLE_DOCS === 'true';

// Basic Auth بسيط من غير مكتبات
const docsAuth = (req: Request, res: Response, next: NextFunction) => {
  // في الـ development مفيش باسورد
  if (process.env.NODE_ENV !== 'production') return next();

  const user = process.env.DOCS_USER;
  const pass = process.env.DOCS_PASSWORD;
  if (!user || !pass) return res.status(503).send('Docs credentials not configured');

  const header = req.headers.authorization ?? '';
  const [scheme, encoded] = header.split(' ');
  const [u = '', p = ''] = Buffer.from(encoded ?? '', 'base64').toString().split(':');

  const safeEqual = (a: string, b: string) => {
    const ab = Buffer.from(a);
    const bb = Buffer.from(b);
    return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
  };

  if (scheme === 'Basic' && safeEqual(u, user) && safeEqual(p, pass)) return next();

  res.setHeader('WWW-Authenticate', 'Basic realm="API Docs"');
  return res.status(401).send('Authentication required');
};

if (docsEnabled) {
  app.use(
    '/api-docs',
    docsAuth,
    swaggerUi.serve,
    swaggerUi.setup(swaggerFile, {
      customSiteTitle: 'Keeto API Docs',
      swaggerOptions: {
        persistAuthorization: true,
        docExpansion: 'none',
        filter: true,
        displayRequestDuration: true,
        // tagsSorter: 'alpha',
      },
    })
  );
  app.get('/swagger.json', docsAuth, (_req, res) => res.json(swaggerFile));
}
/* ================================================= */

// مسارات الـ API
app.use("/api", ApiRoute);

// معالج مسارات 404
app.use((req, res, next) => {
  // إذا كان الطلب صفحة (Browser) وليس API
  if (!req.path.startsWith("/api") && req.method === "GET") {
    return res.status(404).send(`
      <!DOCTYPE html>
      <html>
      <head>
        <title>Keeto - 404</title>
        <style>
          body { font-family: Arial, sans-serif; background: #f4f6f8; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; }
          .container { text-align: center; background: white; padding: 40px; border-radius: 12px; box-shadow: 0 4px 15px rgba(0,0,0,0.1); }
          h1 { color: #ff6b00; font-size: 50px; margin: 0; }
          p { color: #666; font-size: 18px; }
          a { color: #ff6b00; text-decoration: none; font-weight: bold; }
        </style>
      </head>
      <body>
        <div class="container">
          <h1>404</h1>
          <p>عذراً، الصفحة غير موجودة</p>
          <a href="/">العودة للرئيسية</a>
        </div>
      </body>
      </html>
    `);
  }

  // إذا كان الطلب لـ API غير موجود
  next(new NotFound("Route not found"));
});

// معالج الأخطاء العام
app.use(errorHandler);

const PORT = process.env.PORT || 3000;
httpServer.listen(PORT, () => {
  console.log(`Server is running on http://localhost:${PORT}`);
});
