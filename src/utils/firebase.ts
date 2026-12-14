// import admin from "firebase-admin";

// const serviceAccount = {
//   projectId: process.env.FIREBASE_PROJECT_ID,
//   clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
//   privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, "\n"),
// } as admin.ServiceAccount;

// if (!serviceAccount.privateKey) {
//   throw new Error("Firebase service account is missing in .env");
// }

// if (!admin.apps.length) {
//   admin.initializeApp({
//     credential: admin.credential.cert(serviceAccount),
//   });
// }

// export const messaging: admin.messaging.Messaging = admin.messaging();
// export const firestore = admin.firestore();
// export default admin;


// import admin from "firebase-admin";

// export type FirebaseProjectKey = "primary" | "secondary";

// function buildCredential(envPrefix: string): admin.ServiceAccount {
//     const projectId = process.env[`${envPrefix}_PROJECT_ID`];
//     const clientEmail = process.env[`${envPrefix}_CLIENT_EMAIL`];
//     const privateKey = process.env[`${envPrefix}_PRIVATE_KEY`]?.replace(/\\n/g, "\n");

//     if (!projectId || !clientEmail || !privateKey) {
//         throw new Error(`Firebase service account env vars are missing for prefix "${envPrefix}" (expected ${envPrefix}_PROJECT_ID, ${envPrefix}_CLIENT_EMAIL, ${envPrefix}_PRIVATE_KEY).`);
//     }

//     return { projectId, clientEmail, privateKey };
// }

// function getOrCreateApp(name: string, envPrefix: string): admin.app.App {
//     const existing = admin.apps.find((a) => a?.name === name);
//     if (existing) return existing;

//     return admin.initializeApp(
//         { credential: admin.credential.cert(buildCredential(envPrefix)) },
//         name
//     );
// }

// // Primary project is REQUIRED (this is your original/old Firebase project —
// // FIREBASE_PROJECT_ID / FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY).
// const primaryApp = getOrCreateApp("primary", "FIREBASE");

// // Secondary project is OPTIONAL — only initialized if FIREBASE2_PROJECT_ID is
// // set, so this doesn't break setups that only ever had one Firebase project.
// const secondaryApp: admin.app.App | null = process.env.FIREBASE2_PROJECT_ID
//     ? getOrCreateApp("secondary", "FIREBASE2")
//     : null;

// if (!secondaryApp) {
//     console.warn(
//         "[Firebase] Secondary project not configured (FIREBASE2_PROJECT_ID missing). " +
//         "Notifications for restaurants assigned to the secondary project will fall back to the primary project and likely fail silently (wrong project's tokens)."
//     );
// }

// /**
//  * Returns the Messaging instance for the given Firebase project key.
//  * Defaults to "primary" when no project is specified or the secondary
//  * project isn't configured.
//  */
// export function getMessaging(project: FirebaseProjectKey = "primary"): admin.messaging.Messaging {
//     if (project === "secondary" && secondaryApp) {
//         return secondaryApp.messaging();
//     }
//     return primaryApp.messaging();
// }

// /**
//  * Returns the Firestore instance for the given Firebase project key, if you
//  * ever need per-project Firestore access too. Same fallback behavior as
//  * getMessaging.
//  */
// export function getFirestore(project: FirebaseProjectKey = "primary"): admin.firestore.Firestore {
//     if (project === "secondary" && secondaryApp) {
//         return secondaryApp.firestore();
//     }
//     return primaryApp.firestore();
// }

// // Backward-compatible exports — anything that used to import `messaging` /
// // `firestore` directly keeps working exactly as before, always pointing at
// // the primary project.
// export const messaging: admin.messaging.Messaging = primaryApp.messaging();
// export const firestore: admin.firestore.Firestore = primaryApp.firestore();

// export default admin;




import admin from "firebase-admin";

const PROJECTS: Record<string, string> = {
  primary: "FIREBASE",
  secondary: "FIREBASE2",
  third: "FIREBASE3",
};

// المشروع اللي فيه تطبيقات الأدمن (Android + iOS)
export const ADMIN_PROJECT = "primary";

export type FirebaseProjectKey = string;

function getApp(key: string): admin.app.App {
  const existing = admin.apps.find((a) => a?.name === key);
  if (existing) return existing;

  const prefix = PROJECTS[key];
  if (!prefix) throw new Error(`Unknown Firebase project key: "${key}"`);

  function cleanKey(rawKey: string | undefined): string | undefined {
    if (!rawKey) return undefined;
    let k = rawKey.trim();
    if (k.endsWith(',')) k = k.slice(0, -1).trim();
    if ((k.startsWith('"') && k.endsWith('"')) || (k.startsWith("'") && k.endsWith("'"))) {
      k = k.slice(1, -1).trim();
    }
    return k.replace(/\\n/g, "\n");
  }

  const projectId = process.env[`${prefix}_PROJECT_ID`];
  const clientEmail = process.env[`${prefix}_CLIENT_EMAIL`];
  const privateKey = cleanKey(process.env[`${prefix}_PRIVATE_KEY`]);

  if (!projectId || !clientEmail || !privateKey) {
    throw new Error(`Missing env vars for Firebase project "${key}" (${prefix}_*)`);
  }

  return admin.initializeApp(
    { credential: admin.credential.cert({ projectId, clientEmail, privateKey }) },
    key
  );
}

export function getMessaging(key: string = "primary") {
  return getApp(key).messaging();
}

// للكود القديم اللي بيستورد messaging مباشرة
export const messaging = getMessaging("primary");
export const firestore = getApp("primary").firestore();
export default admin;