// Choosing and cropping a profile picture. The crop happens here, in the page, so the file that
// goes to the server is small; the server still checks and re-encodes whatever it receives.
import { $, h, toast } from "./api.js";

const TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_FILE = 15 * 1024 * 1024; // picked photos can be big; the cropped result is small
const VIEW = 280; // side of the square the person sees, in pixels
const OUTPUT = 512; // side of the picture sent to the server

/** Open the crop dialog for a picked file. Resolves to a PNG blob, or null when cancelled. */
export async function cropPicture(file) {
  if (!TYPES.includes(file.type)) {
    toast("Use a JPG, PNG or WebP picture", true);
    return null;
  }
  if (file.size > MAX_FILE) {
    toast("That picture is too large. Use one under 15 MB", true);
    return null;
  }
  let bitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" }); // honours the phone's rotation
  } catch {
    toast("That picture can't be read", true);
    return null;
  }

  return new Promise((resolve) => {
    // The state of the crop: zoom 1 is the smallest size that still covers the square.
    const cover = Math.max(VIEW / bitmap.width, VIEW / bitmap.height);
    const crop = { zoom: 1, x: 0, y: 0 }; // x and y: how far the picture is moved from the centre
    const canvas = h("canvas", { width: VIEW, height: VIEW, className: "crop-canvas", tabIndex: 0 });
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", "Picture to crop. Drag to move it, or use the arrow keys. Plus and minus change the zoom");
    const zoom = h("input", { type: "range", min: 1, max: 3, step: 0.01, value: 1, ariaLabel: "Zoom" });
    const ctx = canvas.getContext("2d");

    /** Where the picture is drawn when the square has side `side`. */
    const place = (side) => {
      const k = (side / VIEW) * cover * crop.zoom;
      const w = bitmap.width * k;
      const h2 = bitmap.height * k;
      const limitX = (w - side) / 2;
      const limitY = (h2 - side) / 2;
      const x = Math.min(limitX, Math.max(-limitX, crop.x * (side / VIEW)));
      const y = Math.min(limitY, Math.max(-limitY, crop.y * (side / VIEW)));
      return { w, h: h2, dx: side / 2 - w / 2 + x, dy: side / 2 - h2 / 2 + y, x, y };
    };
    const draw = () => {
      const p = place(VIEW);
      crop.x = p.x; // keep the state inside the limits
      crop.y = p.y;
      ctx.clearRect(0, 0, VIEW, VIEW);
      ctx.drawImage(bitmap, p.dx, p.dy, p.w, p.h);
      zoom.value = crop.zoom;
      zoom.style.setProperty("--value", `${((crop.zoom - 1) / 2) * 100}%`);
    };
    const setZoom = (z) => { crop.zoom = Math.min(3, Math.max(1, z)); draw(); };

    let drag = null;
    canvas.onpointerdown = (e) => {
      canvas.setPointerCapture(e.pointerId);
      drag = { px: e.clientX, py: e.clientY, x: crop.x, y: crop.y };
    };
    canvas.onpointermove = (e) => {
      if (!drag) return;
      const scale = VIEW / canvas.getBoundingClientRect().width; // the canvas may be shown smaller
      crop.x = drag.x + (e.clientX - drag.px) * scale;
      crop.y = drag.y + (e.clientY - drag.py) * scale;
      draw();
    };
    canvas.onpointerup = canvas.onpointercancel = () => { drag = null; };
    canvas.onwheel = (e) => { e.preventDefault(); setZoom(crop.zoom - e.deltaY / 600); };
    canvas.onkeydown = (e) => {
      const step = 12;
      const moves = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
      if (moves[e.key]) { crop.x += moves[e.key][0]; crop.y += moves[e.key][1]; draw(); e.preventDefault(); }
      if (e.key === "+" || e.key === "=") setZoom(crop.zoom + 0.1);
      if (e.key === "-") setZoom(crop.zoom - 0.1);
    };
    zoom.oninput = () => setZoom(+zoom.value);

    const dialog = $("cropper");
    const finish = (blob) => { dialog.close(); bitmap.close(); resolve(blob); };
    const use = h("button", { type: "submit", className: "primary compact" }, "Use picture");
    const cancel = h("button", { type: "button", className: "ghost", onclick: () => finish(null) }, "Cancel");
    const form = h("form", { method: "dialog", className: "join-form" },
      h("h2", {}, "Crop your picture"),
      h("p", { className: "muted small" }, "Drag the picture to move it. It will be shown in a circle."),
      h("div", { className: "crop-stage" }, canvas, h("div", { className: "crop-mask", ariaHidden: "true" })),
      h("label", { className: "crop-zoom" }, "Zoom", zoom),
      h("div", { className: "row end" }, cancel, use));
    form.onsubmit = (e) => {
      e.preventDefault();
      const out = h("canvas", { width: OUTPUT, height: OUTPUT });
      const p = place(OUTPUT);
      out.getContext("2d").drawImage(bitmap, p.dx, p.dy, p.w, p.h);
      out.toBlob((blob) => finish(blob), "image/png");
    };
    dialog.replaceChildren(form);
    dialog.oncancel = (e) => { e.preventDefault(); finish(null); };
    draw();
    dialog.showModal();
    canvas.focus();
  });
}
