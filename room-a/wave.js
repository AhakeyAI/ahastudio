function audioEnvelope(wave){
let frame=0
// Store a short rolling envelope of the actual microphone signal.
const levels=new Float32Array(72)
let advance=0,lastSample=0,peak=0
function draw(time){
  const ctx=wave.getContext('2d')
  const width=wave.clientWidth,height=wave.clientHeight,dpr=devicePixelRatio
  if(wave.width!==Math.round(width*dpr)||wave.height!==Math.round(height*dpr)){
    wave.width=Math.round(width*dpr)
    wave.height=Math.round(height*dpr)
  }
  ctx.setTransform(dpr,0,0,dpr,0,0)
  ctx.clearRect(0,0,width,height)
  // Interpolate between the worklet's 40 ms audio frames.
  if(time-advance>=40){
    levels.copyWithin(0,1)
    levels[levels.length-1]=time-lastSample<120?peak:0
    peak=0
    advance=time-advance>=80?time:advance+40
  }
  const step=width/(levels.length-1)
  const gradient=ctx.createLinearGradient(0,0,width,0)
  gradient.addColorStop(0,'#43aa87')
  gradient.addColorStop(.53,'#0c987f')
  gradient.addColorStop(1,'#17a4b1')
  ctx.strokeStyle=gradient
  ctx.lineWidth=2.4
  ctx.lineCap='round'
  for(let i=0;i<levels.length;i++){
    const x=(i+1-(time-advance)/40)*step
    const amplitude=Math.sqrt(levels[i])
    const half=(height-4)*amplitude/2+.05
    ctx.globalAlpha=Math.max(0,Math.min(1,x/16,(width-x)/16))*(.4+.6*amplitude)
    ctx.beginPath()
    ctx.moveTo(x,height/2-half)
    ctx.lineTo(x,height/2+half)
    ctx.stroke()
  }
  frame=requestAnimationFrame(draw)
}

return {
  levels,
  sample(value){peak=Math.max(peak,Math.min(1,value));lastSample=performance.now()},
  show(visible){
    if(visible&&!frame)frame=requestAnimationFrame(draw)
    if(!visible&&frame){
      cancelAnimationFrame(frame)
      frame=advance=peak=0
      levels.fill(0)
    }
  }
}
}
