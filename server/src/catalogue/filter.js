import { compare } from './intent.js';
import { connectivityEvidence, isAccessory, keyboardEvidence, productCategories, productTitle } from './taxonomy.js';

export { discoveryConstraints } from './intent.js';
const dedupe = values => [...new Set(values)];
const messages = Object.freeze({
  ACCESSORY: 'The listing is for an accessory or replacement part.',
  VARIANT_ACCESSORY: 'The selected variant is an accessory or replacement part.',
  CATEGORY_MISMATCH: 'The listing is in a different product category.',
  VARIANT_CATEGORY_MISMATCH: 'The selected variant is in a different product category.',
  CATEGORY_CONFLICT: 'The product category evidence disagrees.',
  CATEGORY_UNKNOWN: 'The product category is unclear.',
  VARIANT_IDENTITY_MISMATCH: 'The offer could not be bound to the selected variant.',
  CONNECTIVITY_MISMATCH: 'The selected offer does not support the required connectivity.',
  CONNECTIVITY_UNKNOWN: 'The required connectivity is unconfirmed for the selected variant.',
  CONNECTIVITY_CONFLICT: 'Connectivity evidence disagrees for the selected variant.',
  KEYBOARD_TYPE_MISMATCH: 'The listing uses a different keyboard switch type.',
  KEYBOARD_TYPE_UNKNOWN: 'The selected variant’s keyboard switch type is unconfirmed.',
  KEYBOARD_TYPE_CONFLICT: 'Keyboard switch evidence disagrees for the selected variant.',
  EXCLUDED_ATTRIBUTE: 'The listing includes an explicitly excluded attribute.',
  EXCLUSION_UNKNOWN: 'An explicitly excluded attribute could not be ruled out.',
  STOCK_UNKNOWN: 'The provider did not confirm stock for this variant.',
  REQUIRED_MISMATCH: 'The selected option misses a required constraint.',
  REQUIRED_UNKNOWN: 'The listing does not confirm a requirement.',
  REQUIRED_CONFLICT: 'The listing gives conflicting information about a requirement.',
  DETAIL_CONFLICT: 'The search listing and product details disagree.',
});

const reason = (code, field = null) => ({ code, message: messages[code], field });
const reject = (code, category, field) => ({ outcome: 'REJECT', category, reasons: [reason(code, field)] });

function specText(specifications, keys) {
  return Object.entries(specifications ?? {})
    .filter(([key, value]) => keys.test(key) && typeof value === 'string')
    .map(([, value]) => value).join(' ');
}

function connectionSpecs(specifications, keys, category) {
  const evidence = connectivityEvidence(specText(specifications, keys), category);
  for (const [name, value] of Object.entries(specifications ?? {})) {
    const mode = name.trim().toLowerCase().replace(/[- ]/g, '_');
    if (typeof value !== 'boolean' || !['bluetooth', 'wireless', 'wired', 'usb_c_audio'].includes(mode)) continue;
    (value ? evidence.present : evidence.absent).add(mode);
  }
  if (evidence.present.has('bluetooth')) evidence.present.add('wireless');
  if (evidence.present.has('usb_c_audio')) evidence.present.add('wired');
  if (evidence.absent.has('wireless')) evidence.absent.add('bluetooth');
  if (evidence.absent.has('wired')) evidence.absent.add('usb_c_audio');
  return evidence;
}

function connectionTitle(title, category) {
  const exactText = String(title ?? '').replace(/\s+with\s+(?:an?\s+)?[^,;]*\b(?:dongle|adapter|receiver)\b.*$/i, '');
  return connectivityEvidence(exactText, category);
}

function commercialExclusion(candidate, value, title) {
  const specs = candidate.variant.specifications ?? {};
  if (value === 'bundles') {
    if (candidate.variant.requires_components || /\b(?:bundle|combo|multipack|pack of [2-9])\b/i.test(title)) return true;
    if (/\b(?:standalone|single unit|device only)\b/i.test(title)) return false;
    return typeof specs.bundle === 'boolean' ? specs.bundle : null;
  }
  const variantCondition = [specText(specs, /^condition$/i), candidate.variant.title].join(' ');
  if (value === 'refurbished' && /\b(?:refurbished|renewed|reconditioned)\b/i.test(variantCondition)) return true;
  if (value === 'used' && /\b(?:used|pre[\s-]*owned|second[\s-]*hand)\b/i.test(variantCondition)) return true;
  if (/\b(?:brand new|factory sealed)\b/i.test(variantCondition) || /^new$/i.test(specs.condition ?? '')) return false;
  // A provider-inferred condition cannot resolve a mandatory exclusion.
  return null;
}

const canonical = text => String(text ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');

function descriptionText(value) {
  if (!value || value.length > 100_000) return '';
  // Read visible copy only. Ignore attributes, embedded markup content and provider-generated options.
  const visible = value.replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|template|iframe|svg|video|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/?(?:p|li|div|h[1-6]|tr|br)\b(?:[^"'>]|"[^"]*"|'[^']*')*>/gi, '\n')
    .replace(/<\/?[a-z][\w:-]*\b(?:[^"'>]|"[^"]*"|'[^']*')*>/gi, '')
    .replace(/&nbsp;|&#160;/gi, ' ');
  return /</.test(visible) ? '' : visible;
}

function brandState({ product, variant }, name, excluding, description) {
  const labels = [product.brand, ...Array.from(description.matchAll(
    /^\s*(?:brand|brand name)\s*:\s*([\p{L}\p{N}][\p{L}\p{N} .&+®™'’-]{0,60})\s*$/gimu), match => match[1])];
  for (const specs of [variant.specifications, product.specifications]) {
    for (const [key, value] of Object.entries(specs ?? {})) {
      if (canonical(key) === 'brand' && typeof value === 'string') labels.push(value);
    }
  }
  const brands = dedupe(labels.map(canonical).filter(value => value && !['unknown', 'generic', 'unbranded', 'n/a'].includes(value)));
  const wanted = canonical(name);
  if (excluding && canonical(product.manufacturer) === wanted) return true;
  if (brands.includes(wanted)) return excluding || brands.length === 1 ? true : null;
  const identified = [variant.title, product.title].some(title => {
    const lead = canonical(productTitle(title)).replace(/^(?:(?:wireless|wired|gaming|bluetooth|mechanical)\s+)+/, '');
    if (!lead.startsWith(wanted)) return false;
    const tail = lead.slice(wanted.length);
    return (!tail || /^[\s®™,:]/.test(tail)) && !/^[\s-]*compatible\b/.test(tail);
  });
  if (identified) return excluding || !brands.length ? true : null;
  return brands.length > 1 ? 'conflict' : brands.length === 1 ? false : null;
}

function typedValues(variant, field, description) {
  const title = String(variant.title ?? '').split(/\b(?:compatible with|for use with)\b/i)[0];
  // Shopify normalizes options by inference. They can be displayed but cannot prove a specification.
  const facts = Object.entries(variant.specifications ?? {});
  const values = new Set();
  if (field === 'switch_type') {
    for (const [key, value] of [...facts, ['title', title]]) {
      if (!/^(?:title|switch(?:es|[ _-]?(?:color|type))?)$/i.test(key)) continue;
      for (const match of canonical(value).matchAll(/\b(red|blue|brown|black|silver|yellow|green|white)\b/g)) {
        if (key !== 'title' || (/^\s+(?:mechanical\s+)?switch(?:es)?\b/.test(match.input.slice(match.index + match[0].length))
          && !/\b(?:without|no|not|supports?|optional)\b[^,;.]*$/.test(match.input.slice(0, match.index)))) values.add(match[1]);
      }
    }
    for (const match of description.matchAll(/(?:^|[.:!\n])\s*(?:featuring|equipped with|comes with)\s+(red|blue|brown|black|silver|yellow|green|white)\s+mechanical switches\b/gi)) {
      values.add(match[1].toLowerCase());
    }
  } else if (field === 'refresh_rate') {
    for (const [key, value] of facts) {
      if (!/^(?:max[ _-]?)?refresh[ _-]?rate(?:[ _-]?\(?hz\)?)?$/i.test(key)) continue;
      const number = /^(\d+(?:\.\d+)?)\s*(?:hz)?$/i.exec(String(value).trim());
      if (number) values.add(Number(number[1]));
    }
    if (productCategories(title).includes('monitor')) {
      for (const match of title.matchAll(/\b(\d+(?:\.\d+)?)\s*hz\b/gi)) {
        const clause = title.slice(title.lastIndexOf(',', match.index) + 1);
        if (!/\b(?:polling|report rate|power|mains|input frequency|touch sampling)\b/i.test(clause.split(',')[0])) {
          values.add(Number(match[1]));
        }
      }
    }
  } else {
    const pattern = field === 'gaming' ? /\bgaming\b/i : /\brechargeable\b/i;
    const negative = field === 'gaming' ? /\b(?:non|not)[ -]+gaming\b/i : /\b(?:non|not)[ -]+rechargeable\b/i;
    if (negative.test(title)) values.add(false);
    else if (pattern.test(title)) values.add(true);
    if (field === 'rechargeable' && /(?:^|[.:!\n])\s*[✔✓]?\s*built[- ]in(?:\s+\w+){0,4}\s+rechargeable(?:\s+\w+){0,5}\s+battery\b/i.test(description)) values.add(true);
    for (const [key, value] of facts) {
      if (canonical(key) === field && /^(?:true|yes|false|no)$/i.test(String(value))) values.add(/^(?:true|yes)$/i.test(String(value)));
      if (field === 'rechargeable' && /^battery[ _-]?type$/i.test(key) && pattern.test(value)) values.add(!negative.test(value));
    }
  }
  return [...values];
}

function satisfies(candidate, rule, excluding, description) {
  const { product, variant, offer } = candidate;
  const { field } = rule;
  if (field === 'brand') return brandState(candidate, rule.value, excluding, description);
  if (field === 'item_price') return compare(offer.price.amount, rule);
  if (field === 'item_plus_shipping' || field === 'payable_total') {
    // Shopify supplies estimates. The item amount alone can already exceed a ceiling.
    if (['LT', 'LTE'].includes(rule.operator) && !compare(offer.price.amount, rule)) return false;
    return null;
  }
  if (field === 'rating') {
    const rating = variant.rating ?? product.rating;
    return rating?.scale_max === 5 ? compare(rating.value, rule) : null;
  }
  const values = typedValues(variant, field, description);
  return values.length > 1 ? 'conflict' : values.length === 1 ? compare(values[0], rule) : null;
}

const extraFields = new Set(['brand', 'switch_type', 'refresh_rate', 'gaming', 'rechargeable',
  'rating', 'item_price', 'item_plus_shipping', 'payable_total']);

export function matchedPreferences(candidate, constraints) {
  return constraints.intent.preferred.filter(rule => {
    const attributes = { ...constraints.attributes };
    if (rule.field === 'connectivity') attributes.connectivity = [rule.value];
    else if (rule.field === 'keyboard_type') attributes.keyboard_type = rule.value;
    else if (!extraFields.has(rule.field)) return false;
    const intent = { ...constraints.intent, required: [rule] };
    return assessDiscoveryOffer(candidate, { ...constraints, attributes, intent }).outcome === 'MATCH';
  });
}
export function assessDiscoveryOffer(candidate, constraints) {
  const { product, variant, offer } = candidate;
  if (candidate.detail_rejection) return candidate.detail_rejection;
  if (!variant?.id || offer?.variant_id !== variant.id) {
    return reject('VARIANT_IDENTITY_MISMATCH', null);
  }
  const variantTitle = productTitle(variant.title);
  const parentTitle = productTitle(product.title);
  const description = descriptionText(variant.description);
  const options = variant.options ?? [];
  if (isAccessory(variantTitle) || options.some(option => isAccessory(option.label))) return reject('VARIANT_ACCESSORY', null);
  if (isAccessory(parentTitle)) return reject('ACCESSORY', null);
  const variantTypes = productCategories(variantTitle);
  const parentTypes = productCategories(parentTitle);
  const listedTypes = dedupe((product.categories ?? []).flatMap(entry =>
    productCategories(entry.value.split(/\s*>\s*/).at(-1))));
  const known = dedupe([...variantTypes, ...parentTypes, ...listedTypes]);
  // Require a selected USB-C title and explicit device wording, not a generic accessory mention.
  if (!known.length && /\busb[- ]?c\b/i.test(variantTitle)
    && /\bthis (?:[\w-]+,\s*)?wired earbud connects\b/i.test(description)) known.push('headset');
  const category = known.length === 1 ? known[0] : null;
  if (constraints.category && variantTypes.length === 1 && !variantTypes.includes(constraints.category)) {
    return reject('VARIANT_CATEGORY_MISMATCH', variantTypes[0]);
  }
  if (constraints.category && category && constraints.category !== category) return reject('CATEGORY_MISMATCH', category);
  const gaps = [];
  for (const field of candidate.detail_conflicts ?? []) gaps.push(reason('DETAIL_CONFLICT', field));
  for (const group of ['excluded', 'required']) {
    const excluding = group === 'excluded';
    for (const rule of constraints.intent[group]) {
      if (!extraFields.has(rule.field)) continue;
      const state = satisfies(candidate, rule, excluding, description);
      if (state === excluding) return reject(excluding ? 'EXCLUDED_ATTRIBUTE' : 'REQUIRED_MISMATCH', category, rule.field);
      if (state === null) gaps.push(reason(excluding ? 'EXCLUSION_UNKNOWN' : 'REQUIRED_UNKNOWN', rule.field));
      if (state === 'conflict') gaps.push(reason('REQUIRED_CONFLICT', rule.field));
    }
  }
  if (!category) gaps.push(reason(known.length ? 'CATEGORY_CONFLICT' : 'CATEGORY_UNKNOWN'));

  const connKeys = /^(?:connectivity|connections?|connection[ _-]?type|interface|audio[ _-]?(?:input|connection|interface))$/i;
  const keyboardKeys = /^(?:keyboard[ _-]?type|switch(?:[ _-]?type|[ _-]?technology)?|switches)$/i;
  const selectedMode = connectionTitle(variant.title, category);
  const selectedSpecs = connectionSpecs(variant.specifications, connKeys, category);
  const parentMode = connectionTitle(product.title, category);
  const parentSpecs = connectionSpecs(product.specifications, connKeys, category);
  const modeOptions = options.filter(option => connKeys.test(option.name)
    || /\b(?:bluetooth|wireless|wired|usb[\s-]*c|3\.5\s*mm)\b/i.test(option.label));
  const optionMode = connectivityEvidence(modeOptions.map(option => option.label).join(' '), category);
  const hasSelectedConnection = modeOptions.length > 0 || [selectedMode, selectedSpecs]
    .some(value => value.present.size || value.absent.size);

  function connectivityState(mode) {
    const selectedPresent = selectedMode.present.has(mode) || selectedSpecs.present.has(mode);
    const selectedAbsent = selectedMode.absent.has(mode) || selectedSpecs.absent.has(mode);
    const parentPresent = parentMode.present.has(mode) || parentSpecs.present.has(mode);
    const parentAbsent = parentMode.absent.has(mode) || parentSpecs.absent.has(mode);
    const exact = selectedPresent || selectedAbsent;
    const present = selectedPresent || (!exact && !hasSelectedConnection && parentPresent);
    const absent = selectedAbsent || (!exact && !hasSelectedConnection && parentAbsent);
    if ((present && (absent || optionMode.absent.has(mode))) || (absent && optionMode.present.has(mode))) return 'conflict';
    return present ? 'yes' : absent ? 'no' : 'unknown';
  }

  for (const mode of constraints.attributes.connectivity) {
    const state = connectivityState(mode);
    if (state === 'no') return reject('CONNECTIVITY_MISMATCH', category, mode);
    if (state !== 'yes') gaps.push(reason(state === 'conflict' ? 'CONNECTIVITY_CONFLICT' : 'CONNECTIVITY_UNKNOWN', mode));
  }

  const requestedType = constraints.attributes.keyboard_type;
  const selectedTypes = dedupe([keyboardEvidence(variantTitle),
    keyboardEvidence(specText(variant.specifications, keyboardKeys))].filter(Boolean));
  const switchOptions = options.filter(option => keyboardKeys.test(option.name) || keyboardEvidence(option.label));
  const optionType = keyboardEvidence(switchOptions.map(option => option.label).join(' '));
  const parentSwitches = [keyboardEvidence(parentTitle), keyboardEvidence(specText(product.specifications, keyboardKeys))];
  const types = selectedTypes.length ? selectedTypes : switchOptions.length ? [] : dedupe(parentSwitches.filter(Boolean));
  const keyboardState = types.length > 1 || types.includes('conflict') || (types.length && optionType && types[0] !== optionType)
    ? 'conflict' : types[0] ?? null;
  if (requestedType) {
    if (keyboardState && keyboardState !== 'conflict' && keyboardState !== requestedType) return reject('KEYBOARD_TYPE_MISMATCH', category, requestedType);
    if (keyboardState !== requestedType) gaps.push(reason(keyboardState ? 'KEYBOARD_TYPE_CONFLICT' : 'KEYBOARD_TYPE_UNKNOWN', requestedType));
  }

  for (const value of constraints.exclude) {
    if (value === 'accessories') continue;
    let state = null;
    if (value === 'mechanical' || value === 'membrane') {
      if (keyboardState && keyboardState !== 'conflict') state = keyboardState === value;
    } else if (['bundles', 'refurbished', 'used'].includes(value)) {
      state = commercialExclusion(candidate, value, [variantTitle, parentTitle].join(' '));
    } else {
      const connection = connectivityState(value);
      if (connection === 'yes' || connection === 'no') state = connection === 'yes';
    }
    if (state === true) return reject('EXCLUDED_ATTRIBUTE', category, value);
    if (state === null) gaps.push(reason('EXCLUSION_UNKNOWN', value));
  }
  if (offer.available == null) gaps.push(reason('STOCK_UNKNOWN'));
  return { outcome: gaps.length ? 'NEEDS_EVIDENCE' : 'MATCH', category, reasons: gaps };
}
