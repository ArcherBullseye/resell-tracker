// Deal scoring — turns a scanned clearance product into a buy/skip decision.
//
// Source-agnostic on purpose: it takes a resale price and (optionally) a
// sell-through rate, wherever those came from. Today the resale price is the
// retailer's own was-price (basis 'retail') computed with zero network calls.
// When real eBay sold comps arrive (via the browser extension, which can read
// eBay's server-rendered sold-search HTML that the server itself gets 403'd on),
// the same function produces a far better score from basis 'sold' + sell_through.
//
// buy_score = estimated net profit × velocity  — exactly "profit × how likely
// it is to actually sell". Velocity is the sell-through rate when known;
// until then a neutral factor keeps scores comparable (ranking falls back to
// pure projected profit, which is honest given no demand signal yet).

const NEUTRAL_VELOCITY = 0.6;

function round2(n) {
  return n == null ? null : Math.round(n * 100) / 100;
}

// buyPrice   — what you'd pay (clearance now_price)
// resalePrice — expected resale (retail was_price today, eBay sold median later)
// sellThrough — 0..1 fraction of recent comparable listings that sold (or null)
// feePct/shipEst — marketplace cut and packing/postage estimate
function scoreDeal({ buyPrice, resalePrice, sellThrough = null, feePct = 13, shipEst = 0 }) {
  const buy = Number(buyPrice);
  const resale = Number(resalePrice);
  if (!isFinite(buy) || buy <= 0 || !isFinite(resale) || resale <= 0) {
    return { est_profit: null, roi: null, buy_score: null };
  }

  const netResale = resale * (1 - (Number(feePct) || 0) / 100) - (Number(shipEst) || 0);
  const estProfit = netResale - buy;
  const roi = estProfit / buy * 100;

  const velocity = (sellThrough != null && isFinite(sellThrough))
    ? Math.max(0, Math.min(1, Number(sellThrough)))
    : NEUTRAL_VELOCITY;

  // Only positive-profit deals earn a score; losers sort to the bottom (null).
  const buyScore = estProfit > 0 ? estProfit * velocity : 0;

  return {
    est_profit: round2(estProfit),
    roi: Math.round(roi),
    buy_score: round2(buyScore),
  };
}

module.exports = { scoreDeal, NEUTRAL_VELOCITY };
