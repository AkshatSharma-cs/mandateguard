const families = {
  mouse: /\b(?:mouse|mice|trackballs?)\b/i,
  keyboard: /\bkeyboards?\b|メカニカルキーボード/i,
  headset: /\b(?:headphones?|headsets?|earbuds?|earphones?|ear\s*buds?|ear\s*phones?)\b/i,
  monitor: /\bmonitors?\b/i,
  webcam: /\bweb\s*cams?\b/i,
};

export const categories = Object.freeze(Object.keys(families));
export const connectivity = Object.freeze(['wireless', 'bluetooth', 'wired', 'usb_c_audio']);
export const keyboardTypes = Object.freeze(['mechanical', 'membrane']);
export const exclusions = Object.freeze(['accessories', 'bundles', 'refurbished', 'used', ...connectivity, ...keyboardTypes]);

export function productCategories(value) {
  return categories.filter(category => families[category].test(value ?? ''));
}

export function productTitle(value) {
  return String(value ?? '').split(/[,;]|\s+(?:with|includes?|including|compatible with|for|featuring)\s+/i, 1)[0];
}

const accessory = /\b(?:mouse\s*(?:pads?|mats?|feet|skates?)|key\s*caps?|replacement\s+(?:switches?|parts?|plates?|ear\s*(?:tips?|pads?)|cables?)|(?:extra|spare)\s+parts?|foam\s+kits?|(?:(?:pcb|mount(?:ing)?|switch|brass|polycarbonate|alumin(?:um|ium)|steel|fr4)\s+)+plates?|(?:plates?|pcb)\s+only|barebones|(?:keyboard|headphone|earbuds?|charging)\s+cases?|ear\s*(?:tips?|pads?))\b|マウントプレート/i;
const accessoryType = /^(?:replacement\s+)?(?:batter(?:y|ies)|cables?|cases?|stands?|mounts?|plates?|adapters?|switches?|parts?|accessor(?:y|ies))$/i;

export function isAccessory(value) {
  const title = productTitle(value).trim();
  const receiver = /\b(?:receivers?|dongles?)\b/i.exec(title);
  return accessory.test(title) || accessoryType.test(title)
    || Boolean(receiver && (!productCategories(title.slice(0, receiver.index)).length || /\b(?:replacement|only)\b/i.test(title)));
}

const wirelessPattern = /\b(?:wireless|cordless|bluetooth|2[.,]4\s*g(?:hz)?)\b/i;
const wiredPattern = /\bwired\b/i;
const typeCPattern = /\b(?:usb[\s‑–-]*c|type[\s‑–-]*c|usb_c_audio)\b/i;
const chargePattern = /\b(?:charg(?:e|er|ing)|power\s+delivery)\b/i;
const usbAudioPattern = /(?:usb[\s‑–-]*c|type[\s‑–-]*c)[\s‑–-]*(?:digital\s+)?audio|\busb_c_audio\b|\bdigital audio (?:over|via) (?:usb[\s‑–-]*c|type[\s‑–-]*c)\b/i;

export function connectivityEvidence(value, category) {
  const text = String(value ?? '');
  const present = new Set();
  const absent = new Set();
  for (const mode of ['bluetooth', 'wireless', 'wired']) {
    if (new RegExp('\\b(?:no|without|non|not)\\b[\\s-]+' + mode + '\\b', 'i').test(text)) absent.add(mode);
  }
  const positive = text.replace(/\b(?:no|without|non|not)[\s-]+(?:bluetooth|wireless|wired)\b/gi, '');
  if (/\bbluetooth\b/i.test(positive)) present.add('bluetooth');
  if (wirelessPattern.test(positive)) present.add('wireless');
  if (wiredPattern.test(positive)) present.add('wired');
  if (usbAudioPattern.test(positive) || (category === 'headset' && typeCPattern.test(positive)
    && !chargePattern.test(positive) && !present.has('wireless'))) {
    present.add('usb_c_audio');
    present.add('wired');
  }
  if (typeCPattern.test(positive) && /\b(?:charging[\s-]*only|only for charging)\b/i.test(positive)) absent.add('usb_c_audio');
  if (present.has('wired') && !present.has('wireless')) {
    absent.add('wireless');
    absent.add('bluetooth');
  }
  if (/\b(?:2[.,]4\s*g(?:hz)?|wireless)[\s-]+only\b/i.test(positive)) absent.add('wired');
  if (/\b2[.,]4\s*g(?:hz)?[\s-]+only\b/i.test(positive)) absent.add('bluetooth');
  if (absent.has('wireless')) absent.add('bluetooth');
  return { present, absent };
}

export function keyboardEvidence(value) {
  const text = String(value ?? '');
  const membrane = /\b(?:membrane|rubber[\s-]*dome|mecha[\s-]*membrane)\b/i.test(text);
  const mechanical = /\bmechanical\b|メカニカルキーボード/i.test(text)
    && !/\b(?:non[\s-]*mechanical|semi[\s-]*mechanical|mechanical[\s-]*(?:feel|style|like))\b/i.test(text);
  return membrane && mechanical ? 'conflict' : membrane ? 'membrane' : mechanical ? 'mechanical' : null;
}

export const exclusionPattern = /\b(?:no|without|exclude|excluding|not)\s+(?:any\s+)?(accessor(?:y|ies)|bundles?|refurbished|used|wireless|bluetooth|wired|mechanical|membrane)\b/gi;

export function queryAttributes(query, category) {
  const excluded = [...query.matchAll(exclusionPattern)].map(([, value]) => {
    const term = value.toLowerCase();
    if (term === 'bundle') return 'bundles';
    return term === 'accessory' ? 'accessories' : term;
  });
  const positive = query.replace(exclusionPattern, '');
  const modes = connectivityEvidence(positive, category).present;
  // A USB-C audio request already implies a wired audio connection.
  if (modes.has('usb_c_audio')) modes.delete('wired');
  if (modes.has('bluetooth')) modes.delete('wireless');
  return { connectivity: [...modes], keyboard_type: keyboardEvidence(positive), exclude: excluded };
}
