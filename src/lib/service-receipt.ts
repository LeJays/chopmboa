/* ====================================================================== */
/* ChopMboa — reçu de service (image PNG) + partage WhatsApp               */
/* ====================================================================== */

export interface ServiceReceiptData {
  restaurantName: string;
  driverName: string;
  startedAt: string;
  endedAt: string;
  deliveries: number;
  failed?: number;
  feesFcfa: number;
  shareFcfa: number;
  provisionFcfa: number;
  expensesFcfa: number;
  netFcfa: number;
  cashCollectedFcfa: number;
  distanceKm: number;
  averageMinutes: number | null;
  payPercent: number | null;
}

const GREEN = "#047857";
const DARK = "#0f172a";
const MUTED = "#64748b";
const LINE = "#e2e8f0";

function fcfa(amount: number): string {
  const value = Math.round(Number(amount) || 0);
  return `${value.toLocaleString("fr-FR").replace(/[\u202f\u00a0]/g, " ")} FCFA`;
}

function hourLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }).replace(":", "h");
}

function dayLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleDateString("fr-FR", { day: "2-digit", month: "short", year: "numeric" });
}

function durationLabel(startedAt: string, endedAt: string): string {
  const ms = Math.max(0, new Date(endedAt).getTime() - new Date(startedAt).getTime());
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}`;
}

/** Résumé texte prêt à coller dans WhatsApp. */
export function receiptWhatsAppText(data: ServiceReceiptData): string {
  const lines = [
    `🧾 Reçu de service ChopMboa`,
    `${data.driverName} · ${data.restaurantName}`,
    `📅 ${dayLabel(data.startedAt)} · ${hourLabel(data.startedAt)} → ${hourLabel(data.endedAt)} (${durationLabel(data.startedAt, data.endedAt)})`,
    ``,
    `✅ Livraisons : ${data.deliveries}`,
    `🏁 Échecs : ${data.failed ?? 0}`,
    `🛵 Distance : ${data.distanceKm || 0} km`,
    `⏱️ Temps moyen par course : ${data.averageMinutes != null ? `${data.averageMinutes} min` : "—"}`,
    ``,
    `💵 Frais de livraison générés : ${fcfa(data.feesFcfa)}`,
    `👤 Ma part${data.payPercent != null && data.payPercent !== 100 ? ` (${data.payPercent} %)` : ""} : ${fcfa(data.shareFcfa)}`,
    `🐷 Provision carnet panne : ${fcfa(data.provisionFcfa)}`,
    `⛽ Dépenses véhicule : ${fcfa(data.expensesFcfa)}`,
    `💰 Bénéfice net : ${fcfa(data.netFcfa)}`,
    `💵 Espèces encaissées : ${fcfa(data.cashCollectedFcfa)}`,
    ``,
    `Généré par ChopMboa`,
  ];
  return lines.join("\n");
}

export function whatsappShareUrl(text: string, phone?: string | null): string {
  const digits = phone ? phone.replace(/\D/g, "") : "";
  const international = digits.length === 9 ? `237${digits}` : digits;
  return `https://wa.me/${international}?text=${encodeURIComponent(text)}`;
}

/** Dessine un reçu propre sur un canvas 720 px de large. */
export function buildReceiptCanvas(data: ServiceReceiptData): HTMLCanvasElement {
  const width = 720;
  const rowHeight = 46;
  const rows: [string, string][] = [
    ["Livraisons réussies", String(data.deliveries)],
    ["Échecs", String(data.failed ?? 0)],
    ["Distance parcourue", `${data.distanceKm || 0} km`],
    ["Temps moyen par course", data.averageMinutes != null ? `${data.averageMinutes} min` : "—"],
    ["Frais de livraison générés", fcfa(data.feesFcfa)],
    [`Ma part${data.payPercent != null && data.payPercent !== 100 ? ` (${data.payPercent} %)` : ""}`, fcfa(data.shareFcfa)],
    ["Provision carnet panne", fcfa(data.provisionFcfa)],
    ["Dépenses véhicule", `- ${fcfa(data.expensesFcfa)}`],
    ["Bénéfice net", fcfa(data.netFcfa)],
    ["Espèces encaissées", fcfa(data.cashCollectedFcfa)],
  ];
  const height = 168 + 86 + rows.length * rowHeight + 96;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return canvas;

  // Fond
  ctx.fillStyle = "#f8fafc";
  ctx.fillRect(0, 0, width, height);

  // En-tête vert
  ctx.fillStyle = GREEN;
  ctx.fillRect(0, 0, width, 150);
  ctx.fillStyle = "rgba(255,255,255,0.14)";
  ctx.beginPath();
  ctx.arc(width - 40, 10, 110, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  ctx.font = "800 30px 'Plus Jakarta Sans', Arial, sans-serif";
  ctx.fillText("ChopMboa", 40, 62);
  ctx.font = "600 18px 'Plus Jakarta Sans', Arial, sans-serif";
  ctx.fillStyle = "rgba(255,255,255,0.85)";
  ctx.fillText("Reçu de service · Livraison", 40, 92);
  ctx.font = "700 20px 'Plus Jakarta Sans', Arial, sans-serif";
  ctx.fillStyle = "#ffffff";
  ctx.fillText(data.driverName.slice(0, 40), 40, 126);

  // Sous-en-tête
  ctx.fillStyle = DARK;
  ctx.font = "700 20px 'Plus Jakarta Sans', Arial, sans-serif";
  ctx.fillText(data.restaurantName.slice(0, 46), 40, 186);
  ctx.fillStyle = MUTED;
  ctx.font = "500 15px 'Plus Jakarta Sans', Arial, sans-serif";
  ctx.fillText(
    `${dayLabel(data.startedAt)} · ${hourLabel(data.startedAt)} → ${hourLabel(data.endedAt)} (${durationLabel(data.startedAt, data.endedAt)})`,
    40,
    212,
  );

  // Lignes
  let y = 248;
  ctx.strokeStyle = LINE;
  ctx.lineWidth = 1;
  ctx.strokeRect(40, y - 18, width - 80, rows.length * rowHeight + 16);
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(41, y - 17, width - 82, rows.length * rowHeight + 14);
  rows.forEach(([label, value], index) => {
    if (index > 0) {
      ctx.strokeStyle = LINE;
      ctx.beginPath();
      ctx.moveTo(56, y - 14);
      ctx.lineTo(width - 56, y - 14);
      ctx.stroke();
    }
    ctx.fillStyle = MUTED;
    ctx.font = "500 17px 'Plus Jakarta Sans', Arial, sans-serif";
    ctx.fillText(label, 58, y + 14);
    const bold = label === "Bénéfice net" || index >= 8;
    ctx.fillStyle = bold ? GREEN : DARK;
    ctx.font = `${bold ? "800" : "700"} 18px 'Plus Jakarta Sans', Arial, sans-serif`;
    const valueWidth = ctx.measureText(value).width;
    ctx.fillText(value, width - 58 - valueWidth, y + 14);
    y += rowHeight;
  });

  // Pied
  ctx.fillStyle = MUTED;
  ctx.font = "500 13px 'Plus Jakarta Sans', Arial, sans-serif";
  ctx.fillText("Montants en FCFA, arrondis sans virgule. Reçu généré automatiquement par ChopMboa.", 40, height - 40);
  ctx.fillStyle = GREEN;
  ctx.fillRect(40, height - 26, 54, 4);
  return canvas;
}

export function receiptDataUrl(data: ServiceReceiptData): string {
  return buildReceiptCanvas(data).toDataURL("image/png");
}

async function receiptBlob(data: ServiceReceiptData): Promise<Blob | null> {
  const canvas = buildReceiptCanvas(data);
  return await new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), "image/png"));
}

export async function downloadReceipt(data: ServiceReceiptData): Promise<void> {
  const blob = await receiptBlob(data);
  if (!blob) return;
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `recu-service-${dayLabel(data.startedAt).replace(/\s/g, "-")}.png`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4_000);
}

/** Partage natif (image + texte) si possible, sinon téléchargement de l'image. */
export async function shareReceipt(data: ServiceReceiptData): Promise<"shared" | "downloaded"> {
  const text = receiptWhatsAppText(data);
  const blob = await receiptBlob(data);
  const file = blob ? new File([blob], "recu-service-chopmboa.png", { type: "image/png" }) : null;
  const nav = navigator as Navigator & { canShare?: (data: ShareData) => boolean };
  if (file && nav.share && nav.canShare?.({ files: [file] })) {
    await nav.share({ files: [file], title: "Reçu de service ChopMboa", text });
    return "shared";
  }
  await downloadReceipt(data);
  return "downloaded";
}
