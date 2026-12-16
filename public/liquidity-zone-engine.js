/* Rahasampo Radar: Fair Value Gap and Order Block research engine.
   Closed-candle, deterministic zone detection. No execution and no signal overrides.
   FVG: three-candle imbalance. OB: last opposite candle before a confirmed structure break. */
(function(root){
 "use strict";
 function validBar(b){
  return !!b && b.closed!==false && b.isClosed!==false &&
   [b.open,b.high,b.low,b.close].every(Number.isFinite) &&
   b.low>0 && b.high>=Math.max(b.open,b.close,b.low) &&
   b.low<=Math.min(b.open,b.close,b.high);
 }
 function validSeries(bars){
  return Array.isArray(bars)&&bars.length>=3&&bars.every(validBar);
 }
 function validationState(bars){
  if(!Array.isArray(bars)||bars.length<3)return "INSUFFICIENT_DATA";
  return bars.every(validBar)?"OK":"INVALID_DATA";
 }
 function detectFvgs(bars,options){
  options=options||{};
  if(!validSeries(bars))return {state:validationState(bars),zones:[]};
  var minGapPct=Number.isFinite(options.minGapPct)?Math.max(0,Math.min(2,options.minGapPct)):0.02;
  var zones=[];
  for(var i=2;i<bars.length;i++){
   var a=bars[i-2],c=bars[i],gap;
   if(c.low>a.high){
    gap=(c.low-a.high)/((c.low+a.high)/2)*100;
    if(gap>=minGapPct){
     var filled=false,partial=false,fillIndex=null,fillTime=null,partialAt=null;
     for(var j=i+1;j<bars.length;j++){
      if(bars[j].low<=a.high){filled=true;fillIndex=j;fillTime=Number.isFinite(bars[j].closeTime)?bars[j].closeTime:null;break;}
      if(bars[j].low<c.low){partial=true;if(partialAt===null)partialAt=Number.isFinite(bars[j].closeTime)?bars[j].closeTime:null;}
     }
     zones.push({type:"BULLISH_FVG",direction:"BULLISH",low:a.high,high:c.low,
      midpoint:(a.high+c.low)/2,gapPct:gap,createdIndex:i,createdAt:Number.isFinite(c.closeTime)?c.closeTime:null,
      state:filled?"FILLED":partial?"PARTIALLY_FILLED":"OPEN",fillIndex:fillIndex,fillTime:fillTime,partialAt:partialAt});
    }
   }else if(c.high<a.low){
    gap=(a.low-c.high)/((a.low+c.high)/2)*100;
    if(gap>=minGapPct){
     var bearFilled=false,bearPartial=false,bearFillIndex=null,bearFillTime=null,bearPartialAt=null;
     for(var k=i+1;k<bars.length;k++){
      if(bars[k].high>=a.low){bearFilled=true;bearFillIndex=k;bearFillTime=Number.isFinite(bars[k].closeTime)?bars[k].closeTime:null;break;}
      if(bars[k].high>c.high){bearPartial=true;if(bearPartialAt===null)bearPartialAt=Number.isFinite(bars[k].closeTime)?bars[k].closeTime:null;}
     }
     zones.push({type:"BEARISH_FVG",direction:"BEARISH",low:c.high,high:a.low,
      midpoint:(c.high+a.low)/2,gapPct:gap,createdIndex:i,createdAt:Number.isFinite(c.closeTime)?c.closeTime:null,
      state:bearFilled?"FILLED":bearPartial?"PARTIALLY_FILLED":"OPEN",fillIndex:bearFillIndex,fillTime:bearFillTime,partialAt:bearPartialAt});
    }
   }
  }
  var active=zones.filter(function(z){return z.state!=="FILLED";});
  active.sort(function(a,b){return b.createdIndex-a.createdIndex;});
  return {state:"OK",zones:active.slice(0,12),detected:zones.length,parameters:{minGapPct:minGapPct}};
 }
 function detectOrderBlocks(bars,structure,options){
  options=options||{};
  if(!validSeries(bars))return {state:validationState(bars),zones:[]};
  if(!structure||structure.state!=="OK")return {state:"STRUCTURE_UNAVAILABLE",zones:[]};
  var lookback=Number.isInteger(options.lookback)?Math.max(1,Math.min(20,options.lookback)):8;
  var lastIndex=bars.length-1,events=structure.events||[];
  var breaks=events.filter(function(e){return e.type==="BOS"||e.type==="CHOCH";});
  if(!breaks.length)return {state:"OK",zones:[],reason:"NO_CONFIRMED_BREAK"};
  var event=breaks[breaks.length-1],bull=event.direction==="BULLISH";
  var breakIndex=Number.isInteger(event.confirmedAtIndex)?event.confirmedAtIndex:lastIndex;
  if(breakIndex<1||breakIndex>lastIndex)return {state:"OK",zones:[],reason:"INVALID_BREAK_INDEX"};
  var found=-1;
  for(var i=breakIndex-1;i>=Math.max(0,breakIndex-lookback);i--){
   var candle=bars[i];
   var opposite=bull?candle.close<candle.open:candle.close>candle.open;
   if(opposite){found=i;break;}
  }
  if(found<0)return {state:"OK",zones:[],reason:"NO_OPPOSITE_CANDLE"};
  var ob=bars[found],invalidIndex=null,invalidTime=null,mitigationIndex=null,mitigationTime=null;
  // A block becomes eligible for mitigation only once its structure break is confirmed.
  for(var j=Math.max(found+1,breakIndex);j<=lastIndex;j++){
   var invalid=bull?bars[j].close<ob.low:bars[j].close>ob.high;
   if(invalid){invalidIndex=j;invalidTime=Number.isFinite(bars[j].closeTime)?bars[j].closeTime:null;break;}
   if(mitigationIndex===null&&bars[j].low<=ob.high&&bars[j].high>=ob.low){
    mitigationIndex=j;mitigationTime=Number.isFinite(bars[j].closeTime)?bars[j].closeTime:null;
   }
  }
  var isInvalid=invalidIndex!==null;
  var zone={type:bull?"BULLISH_ORDER_BLOCK":"BEARISH_ORDER_BLOCK",direction:bull?"BULLISH":"BEARISH",
   low:ob.low,high:ob.high,midpoint:(ob.low+ob.high)/2,createdIndex:found,
   createdAt:Number.isFinite(ob.closeTime)?ob.closeTime:null,breakType:event.type,breakLevel:event.level,
   breakIndex:breakIndex,breakTime:Number.isFinite(bars[breakIndex].closeTime)?bars[breakIndex].closeTime:null,
   state:isInvalid?"INVALIDATED":mitigationIndex!==null?"MITIGATED":"UNTESTED",
   mitigationIndex:mitigationIndex,mitigationTime:mitigationTime,
   invalidationIndex:invalidIndex,invalidationTime:invalidTime};
  return {state:"OK",zones:isInvalid?[]:[zone],reason:isInvalid?"INVALIDATED":null};
 }
 function analyze(bars,structure,options){
  options=options||{};
  if(!validSeries(bars)){var state=validationState(bars);return {state:state,fvgs:[],orderBlocks:[]};}
  var f=detectFvgs(bars,options),o=detectOrderBlocks(bars,structure,options);
  return {state:"OK",fvgs:f.zones,orderBlocks:o.zones,
   diagnostics:{fvgDetected:f.detected,orderBlockState:o.reason||o.state},
   asOfIndex:bars.length-1,asOfTime:Number.isFinite(bars[bars.length-1].closeTime)?bars[bars.length-1].closeTime:null,
   parameters:{fvgMinGapPct:f.parameters.minGapPct,orderBlockLookback:Number.isInteger(options&&options.lookback)?options.lookback:8}};
 }
 function analyzeAt(bars,index,options){
  if(!Array.isArray(bars)||!Number.isInteger(index)||index<0||index>=bars.length)
   return {state:"INSUFFICIENT_DATA",fvgs:[],orderBlocks:[],asOfIndex:null,asOfTime:null};
  var prefix=bars.slice(0,index+1);
  var structureEngine=root.MarketStructureEngine;
  if(!structureEngine||typeof structureEngine.analyze!=="function")
   return {state:"STRUCTURE_UNAVAILABLE",fvgs:detectFvgs(prefix,options).zones,orderBlocks:[],asOfIndex:index,asOfTime:Number.isFinite(prefix[index].closeTime)?prefix[index].closeTime:null};
  return analyze(prefix,structureEngine.analyze(prefix,options),options);
 }
 var api={analyze:analyze,analyzeAt:analyzeAt,detectFvgs:detectFvgs,detectOrderBlocks:detectOrderBlocks,validBar:validBar};
 root.LiquidityZoneEngine=api;
 if(typeof module!=="undefined"&&module.exports)module.exports=api;
})(typeof window!=="undefined"?window:globalThis);
