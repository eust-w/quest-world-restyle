// Relief: derive a tangent-space normal map from a texture's brightness, so
// bricks, planks and AI textures catch the light instead of looking printed flat.
// Treats brightness as height (lighter = raised), which suits most materials.

const SIZE = 256; // the normal map only needs coarse detail; keeps this ~5 ms

/**
 * @param {CanvasImageSource} image  the colour texture
 * @param {boolean} rowsUp  true when image row 0 maps to the bottom of the texture
 *                          (an ImageBitmap decoded with flipY), false for a canvas
 * @param {number} strength  steepness of the relief
 */
export function normalMapFrom(image, rowsUp = false, strength = 2.5) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(image, 0, 0, SIZE, SIZE);
  const px = ctx.getImageData(0, 0, SIZE, SIZE);
  const d = px.data;

  const height = new Float32Array(SIZE * SIZE);
  for (let i = 0; i < height.length; i++) {
    height[i] = (0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2]) / 255;
  }
  // Textures tile, so neighbours wrap around the edges.
  const h = (x, y) => height[((y + SIZE) % SIZE) * SIZE + ((x + SIZE) % SIZE)];
  const ySign = rowsUp ? 1 : -1; // texture +V is "up"; canvas rows grow downwards
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      // Sobel gradient
      const dx = (h(x + 1, y - 1) + 2 * h(x + 1, y) + h(x + 1, y + 1)) - (h(x - 1, y - 1) + 2 * h(x - 1, y) + h(x - 1, y + 1));
      const dy = (h(x - 1, y + 1) + 2 * h(x, y + 1) + h(x + 1, y + 1)) - (h(x - 1, y - 1) + 2 * h(x, y - 1) + h(x + 1, y - 1));
      const nx = -dx * strength, ny = -dy * strength * ySign, nz = 1;
      const len = Math.hypot(nx, ny, nz);
      const i = (y * SIZE + x) * 4;
      d[i] = (nx / len * 0.5 + 0.5) * 255;
      d[i + 1] = (ny / len * 0.5 + 0.5) * 255;
      d[i + 2] = (nz / len * 0.5 + 0.5) * 255;
      d[i + 3] = 255;
    }
  }
  ctx.putImageData(px, 0, 0);
  return canvas;
}
