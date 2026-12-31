/** Réduit une photo de preuve de livraison en JPEG léger pour l'envoi. */
export async function compressDeliveryPhoto(file: File): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("Photo illisible."));
      element.src = objectUrl;
    });
    const maxSide = 720;
    const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight));
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Photo indisponible.");
    context.drawImage(image, 0, 0, width, height);
    for (const quality of [0.6, 0.45, 0.3]) {
      const dataUrl = canvas.toDataURL("image/jpeg", quality);
      if (dataUrl.length <= 350_000) return dataUrl;
    }
    return canvas.toDataURL("image/jpeg", 0.25);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/** Réduit une photo de document (CNI, permis) en JPEG léger pour le profil livreur. */
export async function compressDocumentPhoto(file: File): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("Photo illisible."));
      element.src = objectUrl;
    });
    const maxSide = 960;
    const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight));
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Photo indisponible.");
    context.drawImage(image, 0, 0, width, height);
    for (const quality of [0.6, 0.45, 0.3, 0.2]) {
      const dataUrl = canvas.toDataURL("image/jpeg", quality);
      if (dataUrl.length <= 180_000) return dataUrl;
    }
    return canvas.toDataURL("image/jpeg", 0.18);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
