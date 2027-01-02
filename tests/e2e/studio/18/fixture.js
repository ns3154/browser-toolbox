// SPDX-License-Identifier: GPL-3.0-or-later
// 合成网页用文本与样式生成，不读取原图或真实订单。
export const orderPage =
  `<!doctype html><meta charset="utf-8"><title>18 订单确认单</title><link rel="icon" href="data:,">
<style>
body{margin:0;background:#dce6df;color:#182920;font:20px sans-serif}
article{position:absolute;left:160px;top:110px;width:1120px;height:680px;background:white}
header,section,div{position:absolute;left:66px;right:66px}
header{top:49px;border-bottom:1px solid #cfdbd5;padding-bottom:26px;font-size:32px;font-weight:bold}
small{display:block;font-size:16px;color:#496052;margin-top:10px}
b{float:right;color:#15803d;background:#e8f4ea;font-size:18px;padding:8px 18px;border-radius:24px}
section{top:192px;background:#f6fbf8;border:1px solid #cfdcd4;border-radius:12px;padding:24px 30px;font:700 28px/54px monospace}
div{line-height:80px;border-bottom:1px solid #e1ece5}
span{float:right}
</style>
<article><header><b>已支付</b>订单确认单<small>虚构示例凭证 · 2027-01-01 10:14</small></header>
<section>订单编号 ORD-1042<br>订单金额 ¥ 120.00</section>
<div style="top:388px">收件人与地址<span>林小满 · 示例市演示路 42 号</span></div>
<div style="top:468px">联系电话<span>000 0000 0000</span></div>
<div style="top:548px;border:0">备注<span>电子回单，仅用于对账核验</span></div></article>`;

export function rowsPage(kind = "normal") {
  // 每一行都以两个字节记录绝对位置。不能靠等色区域或总高度判定没有重复帧。
  return `<!doctype html><meta charset="utf-8"><title>18 长页 ${kind}</title><link rel="icon" href="data:,">
 <style>body{margin:0}html{scrollbar-width:none}canvas{display:block;width:100%;height:14200px;image-rendering:pixelated}
 #focus{position:absolute;left:0;top:0;width:1px;height:1px}footer{position:fixed;bottom:0;left:0;right:0;height:54px;background:#e34151}</style>
 <body><div id="focus" tabindex="0"></div><canvas width="32" height="14200"></canvas>${
    kind === "footer" ? "<footer>固定底栏</footer>" : ""
  }
 <script>
 const c=document.querySelector("canvas"),g=c.getContext("2d");
 function draw(offset){
 for(let y=0;y<14200;y++){
 const n=y+offset;
 g.fillStyle="rgb("+(n>>8)+","+(n&255)+",99)";g.fillRect(0,y,32,1);
 }}
 draw(0);document.getElementById("focus").focus();scrollTo(0,173);
 document.documentElement.style.scrollBehavior="smooth";
 document.documentElement.style.scrollSnapType="y proximity";
 addEventListener("scroll",()=>{
 if(scrollY>500){
 if("${kind}"==="virtual"){c.dataset.index=String(scrollY);draw(3);}
 if("${kind}"==="seam")draw(5);
 }
 });
 </script>`;
}
