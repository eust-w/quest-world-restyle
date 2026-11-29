// Make an arbitrary image tile seamlessly, for backends without native tiling
// (ComfyUI, cloud APIs). Along each axis the image is cross-faded, near its two
// borders, into a copy of itself shifted by half a tile: the copy is continuous
// across the border, and its own seam sits mid-tile where the fade weight is 0.

function canvasOf(size) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  return c;
}

/** @returns {HTMLCanvasElement} a square, seamlessly tileable copy of `image`. */
export function makeSeamless(image, maxSize = 1024, band = 0.25) {
  const S = Math.floor(Math.min(maxSize, image.width, image.height) / 2) * 2;
  const out = canvasOf(S);
  const ctx = out.getContext('2d');
  ctx.drawImage(image, 0, 0, S, S);

  for (const horizontal of [true, false]) {
    const shifted = canvasOf(S);
    const sctx = shifted.getContext('2d');
    const dx = horizontal ? S / 2 : 0, dy = horizontal ? 0 : S / 2;
    sctx.drawImage(out, dx, dy);
    sctx.drawImage(out, dx - (horizontal ? S : 0), dy - (horizontal ? 0 : S)); // wrap around
    const fade = horizontal ? sctx.createLinearGradient(0, 0, S, 0) : sctx.createLinearGradient(0, 0, 0, S);
    fade.addColorStop(0, 'rgba(0,0,0,1)');
    fade.addColorStop(band, 'rgba(0,0,0,0)');
    fade.addColorStop(1 - band, 'rgba(0,0,0,0)');
    fade.addColorStop(1, 'rgba(0,0,0,1)');
    sctx.globalCompositeOperation = 'destination-in'; // keep the shifted copy only near the borders
    sctx.fillStyle = fade;
    sctx.fillRect(0, 0, S, S);
    ctx.drawImage(shifted, 0, 0);
  }
  return out;
}
