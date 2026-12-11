import { initializeApp } from "firebase/app";
import {
  GoogleAuthProvider,
  getAuth,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from "firebase/auth";
import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from "firebase/firestore";
import firebaseConfig from "../firebase-applet-config.json";
import type { AppSettings, ChatMessage, GroundedSource } from "./types";

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

export enum OperationType {
  CREATE = "create",
  UPDATE = "update",
  DELETE = "delete",
  LIST = "list",
  GET = "get",
  WRITE = "write",
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: Array<{
      providerId?: string | null;
      email?: string | null;
    }>;
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error("Firestore Error: ", JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, "test", "connection"));
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes("the client is offline")
    ) {
      console.error("Please check your Firebase configuration.");
    }
  }
}
void testConnection();

export function subscribeAuthState(
  callback: (user: User | null) => void
): () => void {
  return onAuthStateChanged(auth, callback);
}

export async function signInWithGooglePopup(): Promise<User> {
  const credential = await signInWithPopup(auth, googleProvider);
  return credential.user;
}

export async function signOutUser(): Promise<void> {
  await signOut(auth);
}

export function sanitizeFirestoreId(raw: string, fallbackPrefix = "item"): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 128);
  if (cleaned.length > 0) return cleaned;
  return `${fallbackPrefix}-${Date.now()}`;
}

function sanitizeSources(sources?: GroundedSource[]): GroundedSource[] | undefined {
  if (!Array.isArray(sources) || sources.length === 0) return undefined;
  const cleaned = sources
    .filter(
      (s): s is GroundedSource =>
        Boolean(s) &&
        typeof s.title === "string" &&
        typeof s.uri === "string" &&
        s.uri.trim().length > 0
    )
    .slice(0, 8)
    .map((s) => ({
      title: s.title.trim().slice(0, 200) || "مصدر",
      uri: s.uri.trim().slice(0, 512),
    }));
  return cleaned.length > 0 ? cleaned : undefined;
}

export async function syncUserProfile(user: User): Promise<void> {
  const safeUid = sanitizeFirestoreId(user.uid, "user");
  const path = `users/${safeUid}`;
  const ref = doc(db, "users", safeUid);

  try {
    const snap = await getDoc(ref);
    const email = (user.email || "").slice(0, 320);
    const displayName = (user.displayName || "مستخدم رفيق").slice(0, 120);
    const photoURL = user.photoURL ? user.photoURL.slice(0, 512) : undefined;

    if (!snap.exists()) {
      await setDoc(ref, {
        uid: safeUid,
        email,
        displayName,
        ...(photoURL ? { photoURL } : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        email,
        displayName,
        ...(photoURL ? { photoURL } : {}),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function loadUserPreferences(
  uid: string
): Promise<Partial<AppSettings> | null> {
  const safeUid = sanitizeFirestoreId(uid, "user");
  const path = `users/${safeUid}/settings/preferences`;
  try {
    const snap = await getDoc(doc(db, "users", safeUid, "settings", "preferences"));
    if (!snap.exists()) return null;
    const data = snap.data();
    return {
      characterForm: data.characterForm === "man" ? "man" : "kid",
      voiceType: data.voiceType === "female" ? "female" : "male",
      speechRate:
        data.speechRate === 0.8 ||
        data.speechRate === 0.9 ||
        data.speechRate === 1 ||
        data.speechRate === 1.1 ||
        data.speechRate === 1.3
          ? data.speechRate
          : 1,
      autoSpeak: typeof data.autoSpeak === "boolean" ? data.autoSpeak : true,
      useSearch: typeof data.useSearch === "boolean" ? data.useSearch : true,
      backdropId:
        data.backdropId === "twilight" || data.backdropId === "aurora"
          ? data.backdropId
          : "meadow",
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function saveUserPreferences(
  uid: string,
  settings: AppSettings
): Promise<void> {
  const safeUid = sanitizeFirestoreId(uid, "user");
  const path = `users/${safeUid}/settings/preferences`;
  const ref = doc(db, "users", safeUid, "settings", "preferences");

  const payload = {
    characterForm: settings.characterForm,
    voiceType: settings.voiceType,
    speechRate: settings.speechRate,
    autoSpeak: settings.autoSpeak,
    useSearch: settings.useSearch,
    backdropId: settings.backdropId,
    updatedAt: serverTimestamp(),
  };

  try {
    const existing = await getDoc(ref);
    if (existing.exists()) {
      await updateDoc(ref, payload);
    } else {
      await setDoc(ref, {
        userId: safeUid,
        ...payload,
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function loadLatestConversation(uid: string): Promise<{
  conversationId: string;
  messages: ChatMessage[];
} | null> {
  const safeUid = sanitizeFirestoreId(uid, "user");
  const convCollectionPath = `users/${safeUid}/conversations`;
  try {
    const convQuery = query(
      collection(db, "users", safeUid, "conversations"),
      where("userId", "==", safeUid),
      limit(30)
    );
    const convSnap = await getDocs(convQuery);
    if (convSnap.empty) return null;

    const sortedConvs = [...convSnap.docs].sort((a, b) => {
      const aMs = typeof a.data().updatedAt?.toMillis === "function" ? a.data().updatedAt.toMillis() : 0;
      const bMs = typeof b.data().updatedAt?.toMillis === "function" ? b.data().updatedAt.toMillis() : 0;
      return bMs - aMs;
    });

    const convDoc = sortedConvs[0];
    const conversationId = convDoc.id;
    const msgCollectionPath = `users/${safeUid}/conversations/${conversationId}/messages`;

    try {
      const msgQuery = query(
        collection(db, "users", safeUid, "conversations", conversationId, "messages"),
        where("userId", "==", safeUid),
        limit(100)
      );
      const msgSnap = await getDocs(msgQuery);
      const sortedMsgs = [...msgSnap.docs].sort((a, b) => {
        const aMs = typeof a.data().createdAt?.toMillis === "function" ? a.data().createdAt.toMillis() : 0;
        const bMs = typeof b.data().createdAt?.toMillis === "function" ? b.data().createdAt.toMillis() : 0;
        if (aMs !== bMs) return aMs - bMs;
        return a.id.localeCompare(b.id);
      });

      const messages: ChatMessage[] = sortedMsgs.slice(-60).map((docSnap) => {
        const d = docSnap.data();
        return {
          id: docSnap.id,
          sender: d.sender === "user" ? "user" : "bot",
          text: typeof d.text === "string" ? d.text : "",
          timestamp: typeof d.timestamp === "string" ? d.timestamp : "",
          ...(typeof d.note === "string" && d.note ? { note: d.note } : {}),
          ...(typeof d.isError === "boolean" ? { isError: d.isError } : {}),
          ...(Array.isArray(d.sources) && d.sources.length > 0
            ? { sources: d.sources as GroundedSource[] }
            : {}),
        };
      });
      return { conversationId, messages };
    } catch (msgErr) {
      handleFirestoreError(msgErr, OperationType.LIST, msgCollectionPath);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, convCollectionPath);
  }
}

function buildConversationTitle(messages: ChatMessage[]): string {
  const firstUser = messages.find((m) => m.sender === "user" && m.text.trim());
  const raw = firstUser?.text.trim() || "محادثة مع رفيق";
  return raw.slice(0, 160);
}

export async function createConversationWithMessages(
  uid: string,
  conversationId: string,
  messages: ChatMessage[]
): Promise<void> {
  const safeUid = sanitizeFirestoreId(uid, "user");
  const safeConvId = sanitizeFirestoreId(conversationId, "conv");
  const path = `users/${safeUid}/conversations/${safeConvId}`;

  try {
    const batch = writeBatch(db);
    const convRef = doc(db, "users", safeUid, "conversations", safeConvId);
    const boundedMessages = messages.slice(-60);

    batch.set(convRef, {
      id: safeConvId,
      userId: safeUid,
      title: buildConversationTitle(boundedMessages),
      messageCount: boundedMessages.length,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    for (const msg of boundedMessages) {
      const safeMsgId = sanitizeFirestoreId(msg.id, "msg");
      const msgRef = doc(
        db,
        "users",
        safeUid,
        "conversations",
        safeConvId,
        "messages",
        safeMsgId
      );
      const sources = sanitizeSources(msg.sources);
      batch.set(msgRef, {
        id: safeMsgId,
        conversationId: safeConvId,
        userId: safeUid,
        sender: msg.sender,
        text: msg.text.slice(0, 16000),
        timestamp: (msg.timestamp || "00:00").slice(0, 20),
        ...(msg.note ? { note: msg.note.slice(0, 500) } : {}),
        ...(typeof msg.isError === "boolean" ? { isError: msg.isError } : {}),
        ...(sources ? { sources } : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function upsertConversationMessage(
  uid: string,
  conversationId: string,
  msg: ChatMessage,
  conversationTitle: string,
  messageCount: number
): Promise<void> {
  const safeUid = sanitizeFirestoreId(uid, "user");
  const safeConvId = sanitizeFirestoreId(conversationId, "conv");
  const safeMsgId = sanitizeFirestoreId(msg.id, "msg");
  const convRef = doc(db, "users", safeUid, "conversations", safeConvId);
  const msgRef = doc(
    db,
    "users",
    safeUid,
    "conversations",
    safeConvId,
    "messages",
    safeMsgId
  );
  const path = `users/${safeUid}/conversations/${safeConvId}/messages/${safeMsgId}`;

  try {
    const convSnap = await getDoc(convRef);
    const sources = sanitizeSources(msg.sources);

    if (!convSnap.exists()) {
      const batch = writeBatch(db);
      batch.set(convRef, {
        id: safeConvId,
        userId: safeUid,
        title: (conversationTitle || "محادثة مع رفيق").slice(0, 160),
        messageCount: Math.max(0, Math.min(10000, messageCount)),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      batch.set(msgRef, {
        id: safeMsgId,
        conversationId: safeConvId,
        userId: safeUid,
        sender: msg.sender,
        text: msg.text.slice(0, 16000),
        timestamp: (msg.timestamp || "00:00").slice(0, 20),
        ...(msg.note ? { note: msg.note.slice(0, 500) } : {}),
        ...(typeof msg.isError === "boolean" ? { isError: msg.isError } : {}),
        ...(sources ? { sources } : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      await batch.commit();
      return;
    }

    const msgSnap = await getDoc(msgRef);
    if (!msgSnap.exists()) {
      await setDoc(msgRef, {
        id: safeMsgId,
        conversationId: safeConvId,
        userId: safeUid,
        sender: msg.sender,
        text: msg.text.slice(0, 16000),
        timestamp: (msg.timestamp || "00:00").slice(0, 20),
        ...(msg.note ? { note: msg.note.slice(0, 500) } : {}),
        ...(typeof msg.isError === "boolean" ? { isError: msg.isError } : {}),
        ...(sources ? { sources } : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(msgRef, {
        text: msg.text.slice(0, 16000),
        ...(msg.note !== undefined ? { note: msg.note.slice(0, 500) } : {}),
        ...(msg.isError !== undefined ? { isError: msg.isError } : {}),
        ...(sources ? { sources } : {}),
        updatedAt: serverTimestamp(),
      });
    }

    await updateDoc(convRef, {
      title: (conversationTitle || "محادثة مع رفيق").slice(0, 160),
      messageCount: Math.max(0, Math.min(10000, messageCount)),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function recordUsageLog(
  uid: string,
  actionType: "chat" | "voice" | "tts" | "transcribe",
  status: "ok" | "error",
  latencyMs: number
): Promise<void> {
  const safeUid = sanitizeFirestoreId(uid, "user");
  const logId = sanitizeFirestoreId(`log-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  const path = `users/${safeUid}/usageLogs/${logId}`;
  try {
    await setDoc(doc(db, "users", safeUid, "usageLogs", logId), {
      id: logId,
      userId: safeUid,
      actionType,
      status,
      latencyMs: Math.max(0, Math.min(600000, Math.round(latencyMs))),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}
