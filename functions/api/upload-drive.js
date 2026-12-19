/**
 * Cloudflare Pages Functions: Google ドライブ自動アップロード中継 API
 * POST /api/upload-drive
 *
 * 必要な環境変数（Cloudflare Pages Secrets）:
 * - GOOGLE_CLIENT_ID
 * - GOOGLE_CLIENT_SECRET
 * - GOOGLE_REFRESH_TOKEN
 * - GOOGLE_DRIVE_FOLDER_ID（省略時はマイドライブ直下）
 */

const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const DRIVE_UPLOAD_ENDPOINT = "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart";

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" }
  });
}

/**
 * OAuth 2.0 リフレッシュトークンからアクセストークンを取得する
 */
async function fetchAccessToken(env) {
  const body = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET,
    refresh_token: env.GOOGLE_REFRESH_TOKEN,
    grant_type: "refresh_token"
  });

  const res = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString()
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Token error (${res.status}): ${errText}`);
  }
  const json = await res.json();
  if (!json.access_token) {
    throw new Error("access_token が取得できませんでした");
  }
  return json.access_token;
}

/**
 * Google Drive API (uploadType=multipart) 用にバイナリ配列を結合して送信する
 */
async function uploadFileToDrive(accessToken, file, folderId) {
  const boundary = `piarno_${crypto.randomUUID().replace(/-/g, "")}`;
  const metadata = {
    name: file.name || `capture_${Date.now()}`
  };
  if (folderId) {
    metadata.parents = [folderId];
  }

  const encoder = new TextEncoder();
  const part1 = encoder.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\nContent-Type: ${file.type || "application/octet-stream"}\r\n\r\n`
  );
  const fileBytes = new Uint8Array(await file.arrayBuffer());
  const part2 = encoder.encode(`\r\n--${boundary}--`);

  const body = new Uint8Array(part1.length + fileBytes.length + part2.length);
  body.set(part1, 0);
  body.set(fileBytes, part1.length);
  body.set(part2, part1.length + fileBytes.length);

  const res = await fetch(DRIVE_UPLOAD_ENDPOINT, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": `multipart/related; boundary=${boundary}`
    },
    body
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Drive upload error (${res.status}): ${errText}`);
  }
  return res.json();
}

export async function onRequestPost(context) {
  const { request, env } = context;

  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_REFRESH_TOKEN) {
    return jsonResponse({ ok: false, error: "Google Drive API の環境変数が設定されていません" }, 500);
  }

  try {
    const formData = await request.formData();
    const videoFile = formData.get("video");
    const csvFile = formData.get("csv");

    const targets = [];
    if (videoFile && typeof videoFile.arrayBuffer === "function" && videoFile.size > 0) {
      targets.push(videoFile);
    }
    if (csvFile && typeof csvFile.arrayBuffer === "function" && csvFile.size > 0) {
      targets.push(csvFile);
    }

    if (targets.length === 0) {
      return jsonResponse({ ok: false, error: "アップロード対象のファイルがありません" }, 400);
    }

    const accessToken = await fetchAccessToken(env);
    const folderId = env.GOOGLE_DRIVE_FOLDER_ID || "";
    const uploaded = await Promise.all(
      targets.map((f) => uploadFileToDrive(accessToken, f, folderId))
    );

    return jsonResponse({
      ok: true,
      files: uploaded.map((u) => ({ id: u.id, name: u.name }))
    });
  } catch (err) {
    console.error("[upload-drive]", err);
    return jsonResponse(
      { ok: false, error: err && err.message ? err.message : "アップロードに失敗しました" },
      500
    );
  }
}

