"use strict";
const assert=require("node:assert/strict");
const L=require("../public/liquidity-zone-engine.js");
const M=require("../public/market-structure-engine.js");
function b(o,h,l,c,i){return {open:o,high:h,low:l,close:c,closeTime:1700000000000+i*300000};}
const bullishGap=[
 b(100,102,99,101,0),b(101,104,100,103,1),b(105,108,104,107,2),
 b(107,109,106,108,3),b(108,109,103,105,4)
];
const f=L.detectFvgs(bullishGap,{minGapPct:0});
assert.equal(f.state,"OK");
assert.ok(f.zones.some(z=>z.type==="BULLISH_FVG"&&z.low===102&&z.high===104),
 "three-candle bullish imbalance is identified from the first and third candles");
assert.ok(f.zones.some(z=>z.state==="PARTIALLY_FILLED"||z.state==="FILLED"),
 "later candle overlap updates FVG mitigation state");
const asOfBeforeFuture=L.analyzeAt(bullishGap,3,{minGapPct:0});
assert.equal(asOfBeforeFuture.state,"OK");
assert.equal(asOfBeforeFuture.asOfIndex,3);
assert.ok(asOfBeforeFuture.fvgs.some(z=>z.type==="BULLISH_FVG"&&z.state==="OPEN"),"future candle must not mark an FVG filled in an earlier point-in-time snapshot");
const asOfAfterFuture=L.analyzeAt(bullishGap,4,{minGapPct:0});
assert.ok(asOfAfterFuture.fvgs.some(z=>z.type==="BULLISH_FVG"&&z.state==="PARTIALLY_FILLED"),"later closed candle may update the FVG state");
const bearishGap=[
 b(110,111,108,109,0),b(109,110,106,107,1),b(105,106,102,103,2),
 b(104,105,103,104,3)
];
const bear=L.detectFvgs(bearishGap,{minGapPct:0});
assert.ok(bear.zones.some(z=>z.type==="BEARISH_FVG"&&z.low===106&&z.high===108),
 "three-candle bearish imbalance is identified");
assert.equal(L.detectFvgs([b(1,2,0.5,1,0),{open:1,high:0,low:2,close:1},b(1,2,0.5,1,2)]).state,"INVALID_DATA",
 "malformed OHLC data fails closed");
assert.equal(L.detectFvgs([{open:1,high:2,low:0,close:1}]).state,"INSUFFICIENT_DATA",
 "insufficient history fails closed");
const obBars=[
 b(100,102,99,101,0),b(101,103,100,102,1),b(102,104,101,103,2),
 b(103,104,99,100,3),b(104.5,106,104.2,105,4),b(105,107,104.5,106,5),
 b(106,108,105,107,6),b(107,109,106,108,7),b(108,110,107,109,8)
];
const fakeStructure={state:"OK",events:[{type:"BOS",direction:"BULLISH",level:104}]};
const ob=L.detectOrderBlocks(obBars,fakeStructure,{lookback:8});
assert.equal(ob.state,"OK");
assert.equal(ob.zones.length,1,"confirmed bullish structure break creates one candidate order block");
assert.equal(ob.zones[0].type,"BULLISH_ORDER_BLOCK");
assert.ok(ob.zones[0].low<=ob.zones[0].high);
const touchedOnBreak=[...obBars.slice(0,-1),b(107,109,103,108,9)];
const mitigatedOnCurrent=L.detectOrderBlocks(touchedOnBreak,fakeStructure,{lookback:8});
assert.equal(mitigatedOnCurrent.zones[0].state,"MITIGATED","the current closed break candle must count when it revisits the candidate order block");
assert.equal(mitigatedOnCurrent.zones[0].mitigationIndex,touchedOnBreak.length-1);
assert.equal(mitigatedOnCurrent.zones[0].mitigationTime,touchedOnBreak.at(-1).closeTime);
const historicalBreak={state:"OK",events:[{type:"BOS",direction:"BULLISH",level:104,confirmedAtIndex:8}]};
const preBreakTouch=[...obBars.slice(0,4),b(105,106,100,105,4),...obBars.slice(4)];
const notMitigatedBeforeBreak=L.detectOrderBlocks(preBreakTouch,historicalBreak,{lookback:8});
assert.equal(notMitigatedBeforeBreak.zones[0].state,"UNTESTED",
 "a touch before the BOS confirmation cannot count as mitigation of an unconfirmed order block");
const afterBreak=[...obBars,b(109,111,108,110,9)];
const persisted=L.detectOrderBlocks(afterBreak,historicalBreak,{lookback:8});
assert.equal(persisted.zones[0].createdIndex,3,"the order block is anchored to the last opposite candle before the original break, not the latest candle");
assert.equal(persisted.zones[0].state,"UNTESTED","an unmitigated block remains visible after later candles");
const laterMitigation=[...obBars,b(109,111,103,110,9)];
assert.equal(L.detectOrderBlocks(laterMitigation,historicalBreak,{lookback:8}).zones[0].state,"MITIGATED","a later candle can mitigate the persistent block");
const laterInvalidation=[...obBars,b(109,111,95,96,9),b(96,100,95,99,10)];
const invalidatedLater=L.detectOrderBlocks(laterInvalidation,historicalBreak,{lookback:8});
assert.equal(invalidatedLater.zones.length,0,"an invalidated block cannot revive when a later candle recovers");
assert.equal(invalidatedLater.reason,"INVALIDATED");
const invalidated=L.detectOrderBlocks([...obBars.slice(0,-1),b(107,108,95,96,9)],fakeStructure,{lookback:8});
assert.equal(invalidated.zones.length,0,"a close through the order block invalidates it");
assert.equal(L.detectOrderBlocks(obBars,null).state,"STRUCTURE_UNAVAILABLE",
 "order blocks require a valid structure engine result");
console.log("Liquidity zone engine tests passed.");
