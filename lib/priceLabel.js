// One place that decides how a price is shown to a visitor.
//
// A website type whose BASE USD price is exactly 0 reads FREE everywhere a
// price would be printed. The decision is made on the base USD price before
// any conversion or rounding, so a conversion can never produce "KES 0.00".
// This is display only: charging, checkout routing, coupons and the free
// claim flow do not use it.

const { formatMoney } = require('./currency');

// Change the wording here and it changes everywhere.
const FREE_LABEL = 'FREE';
// Used where a category card says "From $X" and the lowest price is zero.
const FREE_TEASER_LABEL = 'Starts FREE';

function isFreeUsd(priceUsd) {
  if (priceUsd === null || priceUsd === undefined || priceUsd === '') return false;
  const n = Number(priceUsd);
  return Number.isFinite(n) && n === 0;
}

/**
 * @param {number|string|null} priceUsd base price from website_types.price_usd
 * @param {{amount:number,currency:string}|function():{amount:number,currency:string}} [shown]
 *   the amount in the visitor's currency, or a function that produces it.
 *   A function is never called for a free type, so no exchange-rate work is
 *   done for it.
 * @returns {{isFree:boolean, text:string}}
 */
function priceLabel(priceUsd, shown) {
  if (isFreeUsd(priceUsd)) return { isFree: true, text: FREE_LABEL };
  try {
    const value = typeof shown === 'function' ? shown() : shown;
    if (value && Number.isFinite(Number(value.amount)) && value.currency) {
      return { isFree: false, text: formatMoney(value.amount, value.currency) };
    }
  } catch (err) {
    // fall through to the safe default below
  }
  const n = Number(priceUsd);
  return { isFree: false, text: formatMoney(Number.isFinite(n) ? n : 0, 'USD') };
}

/**
 * Wraps a (priceUsd) => { displayPrimary, displaySecondary } formatter so a
 * free type gets FREE and no secondary line, and everything else is
 * returned unchanged.
 */
function withFreeLabel(formatter) {
  return function priceFor(priceUsd) {
    if (isFreeUsd(priceUsd)) {
      return { displayPrimary: FREE_LABEL, displaySecondary: null, isFree: true };
    }
    return { ...formatter(priceUsd), isFree: false };
  };
}

module.exports = { FREE_LABEL, FREE_TEASER_LABEL, isFreeUsd, priceLabel, withFreeLabel };
