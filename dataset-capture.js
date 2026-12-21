/**
 * データ収集モジュール（dataset-capture.js）
 *
 * カメラ映像に全21ランドマークのトラッキングライン（対象指強調）を合成して録画（MP4優先・WebMフォールバック）し、
 * 同期して全21ランドマーク（生座標）・対象指・アプリ判定値・手動マーカー用 is_hit 列を含む CSV を記録する。
 * 停止時に動画ファイルと CSV ファイルを同一セッションIDでペア保存する。
 */

const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17]
];

const FINGER_JOINTS = {
  THUMB: [0, 1, 2, 3, 4],
  INDEX: [5, 6, 7, 8],
  MIDDLE: [9, 10, 11, 12],
  RING: [13, 14, 15, 16],
  PINKY: [17, 18, 19, 20]
};

const CSV_HEADER = (() => {
  const cols = [
    "t_ms",
    "width",
    "height",
    "has_hand",
    "target_finger",
    "label_kind",
    "label_finger",
    "is_hit",
    "ry",
    "vel",
    "stroke",
    "app_hit"
  ];
  for (let i = 0; i < 21; i++) {
    cols.push(`lm${i}_x`, `lm${i}_y`);
  }
  return cols.join(",");
})();

const UPLOAD_ENDPOINT = "/api/upload-drive";

const state = {
  active: false,
  finalized: false,
  startedAtMs: 0,
  recorder: null,
  recordStream: null,
  canvas: null,
  ctx: null,
  video: null,
  chunks: [],
  mimeType: "",
  ext: "mp4",
  rows: [],
  sessionId: "",
  labelKind: "play",
  recorderError: "",
  stopFallbackTimer: null,
  uploadState: "idle", // "idle" | "uploading" | "done" | "error"
  uploadError: "",
  uploadResetTimer: null,
  onStatusChange: null
};

/**
 * 録画用キャンバスへカメラ映像＋全21点のトラッキングライン（対象指強調）を合成描画する
 * ※CSVの生座標および marker.html の scaleX(-1) 表示と整合させるため、反転なしの生座標系で描画する
 */
function drawCompositeFrame(videoEl, landmarks, targetFinger, appHit) {
  const canvas = state.canvas;
  const ctx = state.ctx;
  if (!canvas || !ctx) return;

  const w = canvas.width;
  const h = canvas.height;
  const srcVideo = videoEl || state.video;
  if (srcVideo && srcVideo.readyState >= 2 && srcVideo.videoWidth > 0) {
    ctx.drawImage(srcVideo, 0, 0, w, h);
  }

  if (!Array.isArray(landmarks) || landmarks.length < 21) return;

  const scale = Math.max(1, Math.min(w, h) / 480);
  const fingerKey = FINGER_JOINTS[targetFinger] ? targetFinger : "THUMB";
  const targetJoints = FINGER_JOINTS[fingerKey];
  const targetSet = new Set(targetJoints);
  const tipIdx = targetJoints[targetJoints.length - 1];
  const targetColor = appHit ? "#ff4d67" : "#00e5ff";

  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  // 非対象の骨格線
  ctx.lineWidth = 2.2 * scale;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.72)";
  ctx.beginPath();
  for (const [a, b] of HAND_CONNECTIONS) {
    if (targetSet.has(a) && targetSet.has(b)) continue;
    ctx.moveTo(landmarks[a].x * w, landmarks[a].y * h);
    ctx.lineTo(landmarks[b].x * w, landmarks[b].y * h);
  }
  ctx.stroke();

  // 対象指の骨格線を強調
  ctx.lineWidth = 4.0 * scale;
  ctx.strokeStyle = targetColor;
  ctx.beginPath();
  for (const [a, b] of HAND_CONNECTIONS) {
    if (!(targetSet.has(a) && targetSet.has(b))) continue;
    ctx.moveTo(landmarks[a].x * w, landmarks[a].y * h);
    ctx.lineTo(landmarks[b].x * w, landmarks[b].y * h);
  }
  ctx.stroke();

  // 全21関節点
  for (let i = 0; i < 21; i++) {
    const px = landmarks[i].x * w;
    const py = landmarks[i].y * h;
    const isTarget = targetSet.has(i);
    const isTip = i === tipIdx;
    ctx.beginPath();
    ctx.arc(px, py, (isTip ? 6.5 : (isTarget ? 4.0 : 2.6)) * scale, 0, Math.PI * 2);
    ctx.fillStyle = isTarget ? targetColor : "rgba(255, 255, 255, 0.85)";
    ctx.fill();
    if (isTip) {
      ctx.lineWidth = 2.0 * scale;
      ctx.strokeStyle = "#ffffff";
      ctx.stroke();
    }
  }

  ctx.restore();
}

/**
 * MediaRecorder で利用可能な映像専用録画形式（MP4優先、非対応時はWebM）の候補一覧を返す
 * ※canvas.captureStream() は映像トラックのみのため、音声コーデック（mp4a / opus）を含めない
 */
function getRecorderMimeCandidates() {
  if (typeof MediaRecorder === "undefined") {
    return [];
  }
  const candidates = [
    { mimeType: "video/mp4;codecs=avc1.42E01E", ext: "mp4" },
    { mimeType: "video/mp4;codecs=avc1", ext: "mp4" },
    { mimeType: "video/mp4", ext: "mp4" },
    { mimeType: "video/webm;codecs=vp9", ext: "webm" },
    { mimeType: "video/webm;codecs=vp8", ext: "webm" },
    { mimeType: "video/webm", ext: "webm" }
  ];
  const supported = [];
  if (typeof MediaRecorder.isTypeSupported === "function") {
    for (const c of candidates) {
      try {
        if (MediaRecorder.isTypeSupported(c.mimeType)) supported.push(c);
      } catch {
        // 判定失敗時は次候補へ
      }
    }
  }
  // ブラウザ既定コーデックへのフォールバックを末尾に追加
  supported.push({ mimeType: "", ext: "webm" });
  return supported;
}

/**
 * 送信・録画エラー状態をトースト通知し、一定時間後にリセットする
 */
function reportCaptureError(message) {
  if (state.uploadResetTimer) {
    clearTimeout(state.uploadResetTimer);
    state.uploadResetTimer = null;
  }
  state.uploadState = "error";
  state.uploadError = message || "不明なエラー";
  notifyStatus();
  state.uploadResetTimer = setTimeout(() => {
    state.uploadState = "idle";
    state.uploadError = "";
    state.uploadResetTimer = null;
    notifyStatus();
  }, 5000);
}

/**
 * セッションID（YYYYMMDD_HHMMSS）を生成する
 */
function buildSessionId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * Google ドライブ中継 API へ動画と CSV を送信する（失敗時はローカル保存せず破棄）
 */
async function uploadToGoogleDrive(baseName, videoBlob, csvBlob, ext, hasRows) {
  if (state.uploadResetTimer) {
    clearTimeout(state.uploadResetTimer);
    state.uploadResetTimer = null;
  }
  if (videoBlob.size === 0 && !hasRows) {
    reportCaptureError(state.recorderError || "録画データが空でした");
    return;
  }

  state.uploadState = "uploading";
  state.uploadError = "";
  notifyStatus();

  const formData = new FormData();
  if (videoBlob.size > 0) {
    formData.append("video", videoBlob, `${baseName}.${ext}`);
  }
  if (hasRows) {
    formData.append("csv", csvBlob, `${baseName}.csv`);
  }

  try {
    const res = await fetch(UPLOAD_ENDPOINT, {
      method: "POST",
      body: formData
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok || !data || !data.ok) {
      throw new Error((data && data.error) || `HTTP ${res.status}`);
    }
    state.uploadState = "done";
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    console.warn("[dataset-capture] Google Drive 送信失敗（データは破棄）:", msg);
    state.uploadState = "error";
    state.uploadError = msg;
  }

  notifyStatus();
  state.uploadResetTimer = setTimeout(() => {
    state.uploadState = "idle";
    state.uploadError = "";
    state.uploadResetTimer = null;
    notifyStatus();
  }, state.uploadState === "done" ? 2800 : 5000);
}

/**
 * 現在データ収集の録画中かどうか
 */
export function isDatasetCapturing() {
  return state.active;
}

/**
 * 状態変更時のコールバックを登録する
 */
export function setDatasetCaptureListener(fn) {
  state.onStatusChange = fn;
}

function notifyStatus() {
  if (typeof state.onStatusChange === "function") {
    state.onStatusChange({
      active: state.active,
      frames: state.rows.length,
      ext: state.ext,
      sessionId: state.sessionId,
      uploadState: state.uploadState,
      uploadError: state.uploadError
    });
  }
}

/**
 * 指定ストリームで MediaRecorder の生成〜start(1000) までを候補順に試行する
 */
function tryStartRecorder(targetStream, candidates, handlers) {
  let lastError = null;
  for (const c of candidates) {
    const optionList = c.mimeType
      ? [{ mimeType: c.mimeType, videoBitsPerSecond: 1500000 }, { mimeType: c.mimeType }]
      : [{ videoBitsPerSecond: 1500000 }, undefined];
    for (const options of optionList) {
      let rec = null;
      try {
        rec = options ? new MediaRecorder(targetStream, options) : new MediaRecorder(targetStream);
        rec.ondataavailable = handlers.ondataavailable;
        rec.onstop = handlers.onstop;
        rec.onerror = handlers.onerror;
        rec.start(1000);
        return { recorder: rec, picked: c };
      } catch (err) {
        lastError = err;
        if (rec) {
          rec.ondataavailable = null;
          rec.onstop = null;
          rec.onerror = null;
        }
      }
    }
  }
  return { recorder: null, picked: null, error: lastError };
}

/**
 * 録画リソースを解放し、溜まった動画・CSV を Google ドライブへ送信する（二重実行防止）
 */
function finalizeAndUpload() {
  if (state.finalized) return;
  state.finalized = true;
  if (state.stopFallbackTimer) {
    clearTimeout(state.stopFallbackTimer);
    state.stopFallbackTimer = null;
  }

  const baseName = `piarno_capture_${state.sessionId}`;
  const ext = state.ext;
  const hasRows = state.rows.length > 0;
  const videoBlob = new Blob(state.chunks, { type: state.mimeType || "video/webm" });
  const csvText = `${CSV_HEADER}\n${state.rows.join("\n")}\n`;
  const csvBlob = new Blob([csvText], { type: "text/csv;charset=utf-8" });

  // captureStream で生成した録画専用トラックのみ停止する（カメラ本体ストリームは維持）
  if (state.canvas && state.recordStream) {
    state.recordStream.getTracks().forEach((t) => t.stop());
  }

  // メモリを即座に解放し、バックグラウンドで Google ドライブへ自動送信する
  state.chunks = [];
  state.rows = [];
  state.recorder = null;
  state.recordStream = null;
  state.canvas = null;
  state.ctx = null;
  state.video = null;
  notifyStatus();

  uploadToGoogleDrive(baseName, videoBlob, csvBlob, ext, hasRows);
}

/**
 * トラッキングライン合成映像の録画と同期CSV記録を開始する
 * @param {MediaStream|null} stream カメラ映像の MediaStream
 * @param {object} [opt]
 * @param {HTMLVideoElement|null} [opt.video=null] 録画合成元の video 要素
 * @param {string} [opt.labelKind="play"] CSVの label_kind
 * @returns {{ ok: boolean, reason?: string, ext?: string }}
 */
export function startDatasetCapture(stream, opt = {}) {
  if (state.active) return { ok: true, ext: state.ext };
  if (!stream || !stream.getVideoTracks || stream.getVideoTracks().length === 0) {
    const reason = "カメラ映像が起動していません";
    reportCaptureError(reason);
    return { ok: false, reason };
  }
  if (typeof MediaRecorder === "undefined") {
    const reason = "このブラウザは録画機能（MediaRecorder）に対応していません";
    reportCaptureError(reason);
    return { ok: false, reason };
  }

  const candidates = getRecorderMimeCandidates();
  const videoEl = opt.video || null;
  let recordStream = null;
  let recordCanvas = null;
  let recordCtx = null;

  // captureStream に対応していれば、カメラ映像＋トラッキングライン合成用キャンバスを録画
  if (videoEl && typeof HTMLCanvasElement !== "undefined" && typeof HTMLCanvasElement.prototype.captureStream === "function") {
    const trackSettings = stream.getVideoTracks()[0].getSettings
      ? stream.getVideoTracks()[0].getSettings()
      : {};
    const cw = videoEl.videoWidth || trackSettings.width || 640;
    const ch = videoEl.videoHeight || trackSettings.height || 480;
    recordCanvas = document.createElement("canvas");
    recordCanvas.width = cw;
    recordCanvas.height = ch;
    recordCtx = recordCanvas.getContext("2d");
    if (recordCtx && videoEl.readyState >= 2 && videoEl.videoWidth > 0) {
      recordCtx.drawImage(videoEl, 0, 0, cw, ch);
    }
    recordStream = recordCanvas.captureStream(30);
  } else {
    console.warn("[dataset-capture] canvas.captureStream 非対応のため生映像で録画します");
    recordStream = new MediaStream(stream.getVideoTracks());
  }

  state.chunks = [];
  state.rows = [];
  state.finalized = false;
  state.recorderError = "";
  if (state.stopFallbackTimer) {
    clearTimeout(state.stopFallbackTimer);
    state.stopFallbackTimer = null;
  }

  const handlers = {
    ondataavailable: (ev) => {
      if (ev.data && ev.data.size > 0) state.chunks.push(ev.data);
    },
    onstop: () => {
      finalizeAndUpload();
    },
    onerror: (ev) => {
      const err = ev && ev.error ? ev.error : null;
      const msg = err && err.message ? err.message : "録画中にエラーが発生しました";
      state.recorderError = msg;
      console.warn("[dataset-capture] MediaRecorder エラー:", msg);
    }
  };

  let started = tryStartRecorder(recordStream, candidates, handlers);
  // 合成キャンバス録画が全候補で失敗した場合、生映像ストリームへフォールバックして再試行
  if (!started.recorder && recordCanvas) {
    console.warn("[dataset-capture] 合成キャンバス録画の開始に失敗したため生映像へフォールバックします:", started.error);
    recordStream.getTracks().forEach((t) => t.stop());
    recordCanvas = null;
    recordCtx = null;
    recordStream = new MediaStream(stream.getVideoTracks());
    started = tryStartRecorder(recordStream, candidates, handlers);
  }

  if (!started.recorder) {
    if (recordCanvas && recordStream) {
      recordStream.getTracks().forEach((t) => t.stop());
    }
    const e = started.error;
    const reason = `録画を開始できませんでした: ${e && e.message ? e.message : e || "非対応形式"}`;
    reportCaptureError(reason);
    return { ok: false, reason };
  }

  const recorder = started.recorder;
  const picked = started.picked;
  state.mimeType = recorder.mimeType || (picked && picked.mimeType) || "video/webm";
  state.ext = state.mimeType.includes("mp4") ? "mp4" : "webm";
  state.sessionId = buildSessionId();
  state.labelKind = opt.labelKind || "play";
  state.recorder = recorder;
  state.recordStream = recordStream;
  state.canvas = recordCanvas;
  state.ctx = recordCtx;
  state.video = videoEl;
  state.startedAtMs = performance.now();
  state.active = true;

  notifyStatus();
  return { ok: true, ext: state.ext };
}

/**
 * 録画とCSV記録を停止し、動画・CSVファイルを保存する
 */
export function stopDatasetCapture() {
  if (!state.active) return;
  state.active = false;
  const recorder = state.recorder;
  if (recorder && recorder.state !== "inactive") {
    try {
      // onstop が発火しない環境への保険として一定時間後に強制送信する
      state.stopFallbackTimer = setTimeout(() => {
        if (!state.finalized) finalizeAndUpload();
      }, 1500);
      recorder.stop();
    } catch (err) {
      console.warn("[dataset-capture] recorder.stop() 失敗:", err);
      finalizeAndUpload();
    }
  } else {
    // すでにエラー等で inactive になっていても、取得済みデータがあれば送信する
    finalizeAndUpload();
  }
  notifyStatus();
}

/**
 * 1フレーム分のランドマーク・判定値を同期CSVへ追加し、録画用キャンバスへトラッキングラインを合成描画する
 * @param {object} frame
 * @param {number} frame.now performance.now()
 * @param {number} frame.width Canvas幅
 * @param {number} frame.height Canvas高
 * @param {HTMLVideoElement|null} [frame.video] カメラ映像の video 要素
 * @param {Array<{x:number,y:number}>|null} frame.landmarks 生の正規化21ランドマーク
 * @param {string} frame.targetFinger 対象指キー
 * @param {number} [frame.ry=0]
 * @param {number} [frame.vel=0]
 * @param {number} [frame.stroke=0]
 * @param {boolean} [frame.appHit=false]
 */
export function captureDatasetFrame(frame) {
  if (!state.active) return;
  const targetFinger = frame.targetFinger || "THUMB";
  drawCompositeFrame(frame.video || null, frame.landmarks, targetFinger, Boolean(frame.appHit));

  const tMs = Math.max(0, frame.now - state.startedAtMs).toFixed(1);
  const hasHand = Array.isArray(frame.landmarks) && frame.landmarks.length >= 21;
  const ry = Number.isFinite(frame.ry) ? frame.ry.toFixed(5) : "0";
  const vel = Number.isFinite(frame.vel) ? frame.vel.toFixed(4) : "0";
  const stroke = Number.isFinite(frame.stroke) ? frame.stroke.toFixed(5) : "0";
  const appHit = frame.appHit ? "1" : "0";

  const cols = [
    tMs,
    Math.round(frame.width || 0),
    Math.round(frame.height || 0),
    hasHand ? "1" : "0",
    frame.targetFinger || "THUMB",
    state.labelKind,
    "ALL",
    "0", // is_hit: 録画を確認して手動で1を配置するための列
    ry,
    vel,
    stroke,
    appHit
  ];

  if (hasHand) {
    for (let i = 0; i < 21; i++) {
      const lm = frame.landmarks[i];
      cols.push(lm.x.toFixed(5), lm.y.toFixed(5));
    }
  } else {
    for (let i = 0; i < 42; i++) cols.push("");
  }

  state.rows.push(cols.join(","));
}

