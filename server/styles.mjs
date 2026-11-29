// Style presets. `prompt` drives Stable Diffusion; `surfaces` drives the
// procedural placeholder shown instantly (and when SD is offline):
// kind -> [pattern, baseColor, secondColor]. Patterns: neon brick plank blotch pixel.

export const SURFACE_KINDS = ['wall', 'floor', 'ceiling', 'furniture'];

export const SURFACE_PROMPTS = {
  wall: 'wall surface',
  floor: 'floor surface, top-down view',
  ceiling: 'ceiling surface',
  furniture: 'material surface, close-up',
};

export const PROMPT_SUFFIX =
  'seamless tileable texture, flat even lighting, orthographic, highly detailed';
export const NEGATIVE_PROMPT =
  'text, watermark, logo, people, perspective, horizon, objects, furniture, strong shadows, blurry';

export const STYLES = [
  {
    id: 'cyberpunk', name: '赛博朋克', accent: '#ff2bd6',
    prompt: 'cyberpunk sci-fi, dark metal panels with glowing magenta and cyan neon circuitry',
    surfaces: {
      wall: ['neon', '#0b0f1e', '#ff2bd6'], floor: ['neon', '#05070f', '#00e5ff'],
      ceiling: ['neon', '#080a16', '#7a5cff'], furniture: ['neon', '#141a33', '#00e5ff'],
    },
  },
  {
    id: 'anime', name: '手绘动画', accent: '#ffb86b',
    prompt: 'hand-painted anime background art, soft watercolor, warm pastel colors',
    surfaces: {
      wall: ['blotch', '#f6e7c8', '#e9c9a0'], floor: ['plank', '#b98a5a', '#8c623c'],
      ceiling: ['blotch', '#cfe8f5', '#f4f9fc'], furniture: ['blotch', '#9ccf9a', '#5fa777'],
    },
  },
  {
    id: 'pixel', name: '像素游戏', accent: '#ffd23f',
    prompt: '16-bit pixel art, retro video game tiles, limited color palette',
    surfaces: {
      wall: ['pixel', '#5b6ee1', '#3f3f74'], floor: ['pixel', '#4b692f', '#37946e'],
      ceiling: ['pixel', '#222034', '#45283c'], furniture: ['pixel', '#8f563b', '#663931'],
    },
  },
  {
    id: 'cabin', name: '林间木屋', accent: '#e6a15c',
    prompt: 'cozy rustic log cabin, warm aged wood planks',
    surfaces: {
      wall: ['plank', '#8a5a33', '#5e3a1e'], floor: ['plank', '#6b4526', '#452a14'],
      ceiling: ['plank', '#4a2f18', '#2f1d0e'], furniture: ['plank', '#a8743f', '#7a5028'],
    },
  },
  {
    id: 'castle', name: '中世纪城堡', accent: '#c9b27c',
    prompt: 'medieval castle, weathered grey stone bricks with moss',
    surfaces: {
      wall: ['brick', '#7d7f84', '#55585e'], floor: ['brick', '#5d5a55', '#3d3b38'],
      ceiling: ['blotch', '#3a3836', '#24221f'], furniture: ['plank', '#5b3d24', '#3a2513'],
    },
  },
  {
    id: 'ice', name: '冰川洞穴', accent: '#bdf3ff',
    prompt: 'ice cave, frozen translucent blue ice crystals, frost',
    surfaces: {
      wall: ['blotch', '#9fd8f0', '#3f8fc4'], floor: ['blotch', '#d9f3fb', '#8cc8e6'],
      ceiling: ['blotch', '#2f6f9f', '#7fc3e6'], furniture: ['blotch', '#eaf9ff', '#a9def2'],
    },
  },
  {
    id: 'jungle', name: '丛林遗迹', accent: '#b6e36a',
    prompt: 'overgrown jungle temple ruins, ancient carved stone covered in moss and vines',
    surfaces: {
      wall: ['brick', '#5f7350', '#34482f'], floor: ['blotch', '#4d5a34', '#2c3a1f'],
      ceiling: ['blotch', '#1f3320', '#3f6a3a'], furniture: ['brick', '#7a8468', '#4e5a44'],
    },
  },
  {
    id: 'lava', name: '熔岩地心', accent: '#ff6a00',
    prompt: 'volcanic black basalt rock with glowing orange lava cracks',
    surfaces: {
      wall: ['neon', '#1a0d0a', '#ff6a00'], floor: ['neon', '#120806', '#ffb300'],
      ceiling: ['blotch', '#0d0705', '#3a130a'], furniture: ['neon', '#24120d', '#ff3d00'],
    },
  },
];

export function buildPrompt(stylePrompt, surface) {
  return `${stylePrompt}, ${SURFACE_PROMPTS[surface]}, ${PROMPT_SUFFIX}`;
}
