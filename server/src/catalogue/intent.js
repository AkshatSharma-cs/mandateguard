import { extractMentionedAmounts, ParseError } from '../llm/mandateParser.js';
import { connectivity, keyboardTypes, productCategories, queryAttributes } from './taxonomy.js';

const operators = {
  under: 'LT', below: 'LT', 'less than': 'LT', '<': 'LT', 'up to': 'LTE', 'at most': 'LTE',
  'no more than': 'LTE', 'not more than': 'LTE', maximum: 'LTE', max: 'LTE', '<=': 'LTE', '≤': 'LTE',
  above: 'GT', over: 'GT', 'more than': 'GT', 'greater than': 'GT', '>': 'GT',
  'at least': 'GTE', 'no less than': 'GTE', 'not less than': 'GTE', minimum: 'GTE', min: 'GTE', '>=': 'GTE', '≥': 'GTE',
  exactly: 'EQ', '=': 'EQ',
};
const comparison = Object.keys(operators).sort((a, b) => b.length - a.length).join('|');
const priceNumber = '(?:\\$|USD\\s*)\\s*\\d+(?:,\\d{3})*(?:\\.\\d+)?|\\d+(?:\\.\\d+)?\\s*(?:USD|dollars?)\\b';
const money = new RegExp('(?:(' + comparison + ')\\s*)?(' + priceNumber + ')', 'gi');
const range = new RegExp('(?:\\b(between|from)\\s+)?(' + priceNumber + ')\\s*(and|to|[-–])\\s*(' + priceNumber + ')', 'gi');
const numeric = new RegExp('(?:rated\\s+|rating\\s+of\\s+)?(' + comparison + ')?\\s*(\\d+(?:\\.\\d+)?)\\s*(hz|stars?)\\b', 'gi');
const cues = /\b(preferably|prefer|ideally|optional|must have|must be|required|excluding|excludes?|except(?: for)?|without|avoid|anything but|not|no)(?!\s+(?:more|less) than)(?:\s+|$)|\bnon-/gi;
const unique = values => [...new Set(values)];
const normalize = text => text.trim().replace(/\s+/g, ' ').toLowerCase();
const clarify = message => { throw new ParseError(message); };

function cents(text) {
  const [amount] = extractMentionedAmounts(text);
  if (!amount || amount.parsed_from.trim() !== text.trim() || !Number.isSafeInteger(amount.cents)
    || amount.cents > 100_000_000) clarify('Enter a USD price with at most two decimal places.');
  return amount.cents;
}

function attribute(value) {
  if (connectivity.includes(value)) return 'connectivity';
  if (keyboardTypes.includes(value)) return 'keyboard_type';
  return 'condition';
}

function checkBounds(required) {
  for (const field of unique(required.filter(rule => typeof rule.value === 'number').map(rule => rule.field))) {
    const bounds = required.filter(rule => rule.field === field);
    const step = field === 'rating' || field === 'refresh_rate' ? 0 : 1;
    let low = 0;
    let high = field === 'rating' ? 5 : Infinity;
    for (const { operator, value } of bounds) {
      if (['GT', 'GTE', 'EQ'].includes(operator)) low = Math.max(low, value + (operator === 'GT' ? step : 0));
      if (['LT', 'LTE', 'EQ'].includes(operator)) high = Math.min(high, value - (operator === 'LT' ? step : 0));
    }
    if (low > high || (low === high && !bounds.every(rule => compare(low, rule)))) {
      clarify('The ' + field.replaceAll('_', ' ') + ' limits conflict. Choose a valid range.');
    }
  }
}

export function compare(value, rule) {
  switch (rule.operator) {
    case 'LT': return value < rule.value;
    case 'LTE': return value <= rule.value;
    case 'GT': return value > rule.value;
    case 'GTE': return value >= rule.value;
    default: return value === rule.value;
  }
}

export function discoveryConstraints(input) {
  const { query, market, limit } = input;
  const intent = { required: [], preferred: [], excluded: [], sort: null };
  const { required, excluded } = intent;
  const retrieval = [];
  if (/[€£¥₹]|\b(?:EUR|GBP|CAD|AUD|JPY|INR)\b/i.test(query)) clarify('Use USD for discovery prices.');
  if (/\b(?:about|around|approximately|roughly)\s*(?:USD|\$|\d)/i.test(query)) clarify('Specify an exact limit or a range.');
  const categories = unique([...productCategories(query), input.category].filter(Boolean));
  if (categories.length > 1) clarify('Choose one product category.');
  const category = categories[0] ?? null;

  function add(group, field, value, sourceText, operator = 'EQ', unit) {
    if (intent[group].some(rule => rule.field === field && rule.value === value && rule.operator === operator)) return;
    intent[group].push({ field, operator, value, unit, sourceText: sourceText?.trim() });
  }

  function parseClause(text, group) {
    if (group !== 'required') {
      // A trailing budget following a brand list applies to the search.
      const budget = text.search(/\b(?:under|below|up to|at most|less than|between|above|over)\s+(?:USD|\$)/i);
      if (budget > 0 && text.slice(0, budget).trim()) {
        parseClause(text.slice(0, budget), group);
        parseClause(text.slice(budget), 'required');
        return;
      }
    }
    const source = text.trim();
    text = text.replace(/\b(?:and|but)\s*$/i, '');
    if (!source && group !== 'required') clarify('Specify what you want to prefer or exclude.');
    if (group !== 'excluded' && /\bor\b/i.test(text)) clarify('Choose one alternative or state a price range using “between”.');
    let recognized = false;
    const addRule = (field, value, operator, unit) => {
      recognized = true;
      add(group, field, value, source, operator, unit);
    };
    if (group === 'excluded' && /\S\s+with\b/i.test(text)) clarify('Put required features before the exclusion list.');
    if (/\b\d+(?:\.\d+)?\s*GHz\b/i.test(text)) clarify('Specify wireless or Bluetooth. A specific radio frequency cannot be confirmed.');
    const shipping = /\b(?:including|with|plus)\s+shipping\b/i;
    const total = /\b(?:payable(?: total)?|total|overall|all[- ]in|including (?:all )?(?:shipping and )?(?:tax(?:es)?|fees)(?: and (?:shipping|fees))?|budget|spend|out the door)\b/i;
    const scope = total.test(text) ? 'payable_total' : shipping.test(text) ? 'item_plus_shipping' : 'item_price';
    let prices = 0;
    let rest = text.replace(/\b(cheapest|lowest[- ]price(?:d)?|highest[- ]rated|best[- ]rated|best[- ]value|best[- ]selling|best[- ]sellers?)\b/gi, match => {
      const field = /rated/i.test(match) ? 'rating' : /value/i.test(match) ? 'value'
        : /sell/i.test(match) ? 'sales' : 'item_price';
      if (group !== 'required' || (intent.sort && intent.sort.field !== field)) clarify('Choose one sort order.');
      intent.sort = { field, direction: field === 'item_price' ? 'asc' : 'desc' };
      return ' ';
    }).replace(range, (match, prefix, min, separator, max) => {
      if (!prefix && separator.toLowerCase() === 'and') return match;
      addRule(scope, cents(min), 'GTE', 'USD_CENTS');
      addRule(scope, cents(max), 'LTE', 'USD_CENTS');
      prices++;
      return ' ';
    }).replace(money, (_, op, amount) => {
      addRule(scope, cents(amount), operators[normalize(op ?? '')] ?? 'LTE', 'USD_CENTS');
      prices++;
      return ' ';
    }).replace(/\bbetween\s+(\d+(?:\.\d+)?)\s*(hz|stars?)?\s+and\s+(\d+(?:\.\d+)?)\s*(hz|stars?)\b/gi,
      (_, low, first, high, unit) => {
        if (group === 'excluded') clarify('State the acceptable range or choose one upper or lower limit.');
        if (first && first[0].toLowerCase() !== unit[0].toLowerCase()) clarify('Use the same units for both ends of the range.');
        return 'at least ' + low + unit + ' and at most ' + high + unit;
      }).replace(numeric, (_, op, raw, unit) => {
      const rating = /^star/i.test(unit);
      const value = Number(raw);
      if (!Number.isFinite(value) || (rating && value > 5)) clarify('Use a valid frequency or a rating from 0 to 5.');
      addRule(rating ? 'rating' : 'refresh_rate', value, operators[normalize(op ?? '')] ?? 'EQ', rating ? 'stars' : 'Hz');
      return rating ? ' ' : ' ' + raw + 'Hz ';
    });
    if (prices && group === 'excluded') clarify('State the price you want as a limit or range.');
    if (prices && scope !== 'item_price' && /\b(?:item price|per item|each)\b/i.test(text)) {
      clarify('Specify separate item and total limits in separate searches.');
    }
    if (prices) rest = rest.replace(total, ' ').replace(shipping, ' ').replace(/\b(?:item price|per item|each)\b/gi, ' ');
    if (/\$|\b(?:between|above|below|under|over|at least|at most|more than|less than|shipping|fees|tax|or more|or less)\b|[<>≤≥]|\d\s*(?:dpi|gb|ms|inch|cm|mah)\b/i.test(rest)) {
      clarify('Clarify your limits using USD prices, Hz or star ratings with an explicit comparison.');
    }
    if (group === 'required') retrieval.push(rest.replace(/\b(?:with|and)\s*$/i, ''));
    rest = rest.replace(/\b\d+(?:\.\d+)?Hz\b/g, ' ');
    // Explicit manufacturer names can themselves contain feature words or articles.
    rest = rest.replace(/\bbrands?\s+([^,;]+?)(?=\s+(?:with|and|or)\b|[,;]|$)/gi, (match, name) => {
      if (productCategories(name).length) return match;
      const brand = normalize(name).replace(/[.!?]+$/, '');
      if (!/^[\p{L}\p{N}][\p{L}\p{N} .&+'’-]*$/u.test(brand)) clarify('Specify the manufacturer after “brand”.');
      addRule('brand', brand);
      return ' ';
    });
    if (/\b(?:wireless|bluetooth)\b/i.test(rest) && /\bwired\b/i.test(rest) && !/\b(?:and|dual)\b/i.test(rest)) {
      clarify('Specify wired, wireless, or both using “wired and wireless”.');
    }
    const parsed = queryAttributes(rest, category);
    if (/\b(?:usb[\s‑–-]*c|type[- ]?c)\b/i.test(rest) && !parsed.connectivity.includes('usb_c_audio')) {
      clarify('Specify USB-C audio for headphones. USB-C charging and other port requirements cannot be confirmed.');
    }
    if (parsed.keyboard_type === 'conflict') clarify('Choose mechanical or membrane switches.');
    for (const mode of parsed.connectivity) addRule('connectivity', mode);
    if (parsed.keyboard_type) addRule('keyboard_type', parsed.keyboard_type);
    rest = rest.replace(/\b(red|blue|brown|black|silver|yellow|green|white)\s+switch(?:es)?\b/gi, (_, color) => {
      addRule('switch_type', color.toLowerCase());
      return ' ';
    }).replace(/\b(gaming|rechargeable)\b/gi, value => {
      addRule(value.toLowerCase(), true);
      return ' ';
    });
    if (group === 'excluded') {
      rest = rest.replace(/\b(accessor(?:y|ies)|bundles?|refurbished|used)\b/gi, term => {
        const value = normalize(term);
        addRule('condition', value === 'bundle' ? 'bundles' : value === 'accessory' ? 'accessories' : value);
        return ' ';
      });
    }
    const names = rest.replace(/\b(?:wireless|cordless|bluetooth|wired|mechanical|membrane|usb[\s‑–-]*c(?: audio)?|type[- ]?c|2[.,]4\s*g(?:hz)?)\b/gi, ' ')
      .replace(/\b[\w-]+\b/g, word => productCategories(word).length ? ' ' : word)
      .replace(/\b(?:find|show|me|please|want|need|looking for|a|an|the|any|only|by|from|brands?|models?|made by|products?)\b/gi, ' ')
      .trim().replace(/[.!?]+$/, '');
    if (/\b(?:with|must|has|supports?|rated|switches?|colour|color|battery|compatible|charging|waterproof|silent|ergonomic|rgb|refurbished|used|bundles?|dpi|price|fast|lightweight|black|red|blue|green)\b/i.test(names.replace(/\bwith\s*(?=$|,|and\b)/gi, ''))) {
      clarify('Specify a supported feature, or use “brand” followed by the manufacturer name.');
    }
    for (const part of names.replace(/\bwith\b/gi, '').split(/[,;]|\b(?:and|or)\b/i)) {
      const brand = normalize(part);
      if (!brand) continue;
      if (!/^[\p{L}\p{N}][\p{L}\p{N} .&+'’-]*$/u.test(brand)) clarify('Specify the brand or remove the unsupported requirement.');
      addRule('brand', brand);
    }
    if (!recognized && group !== 'required') clarify('Specify the feature or brand to prefer or exclude.');
  }

  let start = 0;
  let group = 'required';
  for (const cue of query.matchAll(cues)) {
    parseClause(query.slice(start, cue.index), group);
    group = /^(prefer|ideally|optional)/i.test(cue[1]) ? 'preferred'
      : /^(must|required)/i.test(cue[1]) ? 'required' : 'excluded';
    start = cue.index + cue[0].length;
  }
  parseClause(query.slice(start), group);
  if (category) add('required', 'category', category, query);
  for (const mode of input.attributes?.connectivity ?? []) add('required', 'connectivity', mode);
  if (input.attributes?.keyboard_type) add('required', 'keyboard_type', input.attributes.keyboard_type);
  for (const value of input.exclude ?? []) add('excluded', attribute(value), value);

  const caps = required.filter(rule => rule.field === 'item_price' && ['LT', 'LTE', 'EQ'].includes(rule.operator));
  if (input.max_price_cents != null) {
    if (caps.some(rule => rule.value !== input.max_price_cents ||
      (input.max_price_comparator && input.max_price_comparator !== rule.operator))) {
      clarify('The query and item-price limit conflict. Use one consistent ceiling.');
    }
    if (!caps.length) add('required', 'item_price', input.max_price_cents, undefined, input.max_price_comparator ?? 'LTE', 'USD_CENTS');
  }
  checkBounds(required);
  const values = field => unique(required.filter(rule => rule.field === field).map(rule => rule.value));
  for (const field of ['brand', 'switch_type', 'keyboard_type']) {
    if (values(field).length > 1) clarify('Choose one required ' + field.replaceAll('_', ' ') + '.');
  }
  const modes = values('connectivity');
  const keyboardType = values('keyboard_type')[0] ?? null;
  const exclude = unique(excluded.filter(rule => ['condition', 'keyboard_type', 'connectivity'].includes(rule.field)).map(rule => rule.value));
  if (required.some(rule => excluded.some(other => other.field === rule.field && other.value === rule.value && other.operator === rule.operator))
    || (modes.includes('bluetooth') && exclude.includes('wireless'))
    || (modes.includes('usb_c_audio') && exclude.includes('wired'))
    || (category && category !== 'headset' && modes.includes('usb_c_audio'))
    || (category && category !== 'keyboard' && (keyboardType || values('switch_type').length))) {
    clarify('The requested attributes conflict. Remove a conflicting requirement or exclusion.');
  }
  const upper = required.find(rule => rule.field === 'item_price' && ['LT', 'LTE', 'EQ'].includes(rule.operator));
  const item_price = upper ? { max_cents: upper.value, comparator: upper.operator === 'LT' ? 'LT' : 'LTE' } : null;
  const provider_query = retrieval.join(' ').replace(/\s+/g, ' ').replace(/[\s,;]+$/, '').trim();
  if (!provider_query) clarify('Name the product you want to search for.');
  return { query, provider_query, market, category, item_price, intent, limit, exclude,
    attributes: { connectivity: modes, keyboard_type: keyboardType } };
}
