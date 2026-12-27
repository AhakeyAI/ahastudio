(() => {
  const $ = (q) => document.querySelector(q),
    img = $('img'),
    canvas = $('canvas'),
    footer = $('footer'),
    ctx = canvas.getContext('2d'),
    { send, listen } = window.captureUI;
  let choosingWindow = false,
    region,
    anchor,
    active = false;
  const status = (text) => ($('#status').textContent = text);
  const history = $('#history');
  const windows = $('#windows'),
    list = $('#window-list'),
    approve = $('#approve');
  let shownGeneration, loadingGeneration;
  let paused=false, locked=false, dpi=1, engine='';
  const advance=()=>{if(active&&!paused&&!locked)send('next')};
  function freeze(value){
    paused=value;send('hold',paused||locked,shownGeneration);$('#freeze').textContent=value?'恢复实时':'定格当前帧';
    if(!value)advance();
  }
  $('#freeze').onclick=()=>freeze(!paused);
  $('#reselect').onclick=()=>send('reselect');
  $('#fps').onchange=$('#size').onchange=()=>{
    send('quality',{fps:Number($('#fps').value),height:Number($('#size').value)});
    if(locked){clear();send('clear')}
  };
  function invalidate(){
    if(!locked)return;
    clear();send('clear');status('画面尺寸或缩放已变化，请重新圈选');
  }
  addEventListener('resize',invalidate);
  function resetList() {
    windows.hidden = true;
    list.replaceChildren();
    approve.disabled = true;
  }
  list.onchange = () => {
    approve.disabled = !list.value;
  };
  approve.onclick = () => {
    if (windows.hidden || !list.value || approve.disabled || !active) return;
    const token = list.value;
    resetList();
    status('等待已授权窗口的画面');
    send('choose', token);
  };
  history.onclick = () => {
    clear();
    status(active ? '实时预览' : '已停止');
  };
  function clear() {
    if(locked){locked=false;send('hold',paused,shownGeneration);advance()}
    history.hidden = true;
    history.removeAttribute('src');
    anchor = region = null;
    footer.hidden = canvas.hidden = true;
    canvas.width = canvas.height = 0;
    $('#safe').checked = false;
    $('#confirm').disabled = true;
  }
  function stop(note = '已停止') {
    active = false;paused=false;history.hidden=true;history.removeAttribute?.("src");$('#freeze').disabled=true;$('#reselect').hidden=false;
    resetList();
    img.removeAttribute('src');
    clear();
    send('stop');
    status(note);
    $('#start').disabled = true;
    status(note + ' · 请重新选择来源');
    $('#stop').disabled = true;
  }
  $('#start').onclick = () => {
    $('#start').disabled = true;
    $('#stop').disabled = false;
    active = true;
    status(choosingWindow ? '查找窗口中，尚未授权' : '等待画面');
    send('start');
  };
  $('#stop').onclick = () => stop();
  const dimensions = () => [img.naturalWidth, img.naturalHeight];
  function select() {
    if (!active) {
      send('clear');
      return status('请先开始预览');
    }
    clear();
    const [w, h] = dimensions();
    if (shownGeneration===-1 || !w || !h || w * h > 32000000) return status('当前画面不可选');
    locked=true;send('hold',true,shownGeneration);dpi=window.devicePixelRatio||1;
    canvas.width = w;
    canvas.height = h;
    canvas.hidden = false;
    ctx.drawImage(img, 0, 0);
    status('拖动选择，隐私不明请取消');
  }
  function point(e) {
    const b = canvas.getBoundingClientRect(),
      k = Math.min(b.width / canvas.width, b.height / canvas.height);
    const x = (e.clientX - b.left - (b.width - k * canvas.width) / 2) / k,
      y = (e.clientY - b.top - (b.height - k * canvas.height) / 2) / k;
    return {
      x: Math.min(canvas.width, Math.max(0, Math.round(x))),
      y: Math.min(canvas.height, Math.max(0, Math.round(y))),
    };
  }
  canvas.onpointerdown = (e) => {
    if (!footer.hidden) return;
    const b=canvas.getBoundingClientRect(),k=Math.min(b.width/canvas.width,b.height/canvas.height);
    if(Math.abs(e.clientX-b.left-b.width/2)>k*canvas.width/2||Math.abs(e.clientY-b.top-b.height/2)>k*canvas.height/2)return;
    anchor = point(e);
    anchor.frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
    canvas.setPointerCapture(e.pointerId);
  };
  canvas.onpointercancel = () => clear();
  canvas.onpointermove = (e) => {
    if (!anchor) return;
    const p = point(e);
    ctx.putImageData(anchor.frame, 0, 0);
    ctx.strokeStyle = '#7fffd4';
    ctx.lineWidth = 2;
    ctx.strokeRect(anchor.x, anchor.y, p.x - anchor.x, p.y - anchor.y);
  };
  canvas.onpointerup = (e) => {
    if (!anchor) return;
    ctx.putImageData(anchor.frame, 0, 0);
    let p = point(e),
      x = Math.min(anchor.x, p.x),
      y = Math.min(anchor.y, p.y),
      w = Math.abs(anchor.x - p.x),
      h = Math.abs(anchor.y - p.y);
    anchor = null;
    if(w<3&&h<3){
      w=Math.min(32,canvas.width);h=Math.min(32,canvas.height);
      x=Math.max(0,Math.min(canvas.width-w,x-Math.floor(w/2)));
      y=Math.max(0,Math.min(canvas.height-h,y-Math.floor(h/2)));
    }
    if (w < 3 || h < 3) return;
    region = { x, y, w, h };
    ctx.strokeStyle = '#7fffd4';
    ctx.lineWidth = 2;
    ctx.strokeRect(x - 1, y - 1, w + 2, h + 2);
    footer.hidden = false;
  };
  $('#safe').onchange = () => ($('#confirm').disabled = !$('#safe').checked);
  $('#confirm').onclick = () => {
    if (!region || !active || !$('#safe').checked) return;
    const { x, y, w, h } = region,
      width = canvas.width,
      height = canvas.height;
    if((window.devicePixelRatio||1)!==dpi)return invalidate();
    if (dimensions()[0] !== width || dimensions()[1] !== height) {
      clear();
      send('clear');
      return status('画面尺寸已变化，请重新选择');
    }
    const c = document.createElement('canvas'),
      scale = Math.min(1, 800 / w, 600 / h);
    c.width = Math.max(1, Math.floor(w * scale));
    c.height = Math.max(1, Math.floor(h * scale));
    c.getContext('2d').drawImage(canvas, x, y, w, h, 0, 0, c.width, c.height);
    const png=c.toDataURL();
    $('#confirm').disabled=true;
    send('confirm', {
      confirmed: true,
      width,
      height,
      rect: { x: x / width, y: y / height, width: w / width, height: h / height },
      png,
    });
    status('正在核验选区');
  };
  $('#cancel').onclick = () => {
    clear();
    send('clear');
    status('已取消');
  };
  img.onload = () => {
    shownGeneration=loadingGeneration;
    if(locked&&(img.naturalWidth!==canvas.width||img.naturalHeight!==canvas.height))return invalidate();
    $('#freeze').disabled=!active;
    advance();
  };
  img.onerror = () => {
    if (active) stop('画面不可用');
  };
  listen((s) => {
    if(s.fallback){$('#fps').value='5';$('#fluid').disabled=true;engine='adb'}
    if(s.kind){
      $('#fluid').disabled=s.kind==='ios';engine=s.kind==='android'?'adb':s.kind==='ios'?'simctl':'';
      choosingWindow = s.kind === 'windows';
      img.hidden = false;
      $('#start').textContent = s.kind === 'windows' ? '列出可授权的单窗口' : '授权预览 ' + s.name;
    }
    if (s.windows && active) {
      resetList();
      for (const row of [{ token: '', name: '选择一个窗口' }, ...s.windows]) {
        const option = document.createElement('option');
        option.value = row.token;
        option.textContent = row.name;
        list.append(option);
      }
      windows.hidden = false;
      status('请核对窗口标题及内容，隐私不明请停止');
    }
    if (s.stale) {
      shownGeneration=loadingGeneration=-1;
      clear();
      img.removeAttribute('src');
      $('#freeze').disabled=true;
      advance();
    }
    if (s.stop) stop(s.stop);
    if (s.selectionFinished) clear();
    if (s.frame && active) {
      if(locked||paused)return;
      if(s.engine)engine=s.engine;
      loadingGeneration=s.geometryGeneration;
      img.src = s.frame;
      if (!region) status(engine+' 实时预览 · 点击舞台圈选');
    }
    if(s.invalid)invalidate();
    if (s.mode === 'area') select();
    if (s.mode === 'operate') clear();
    if (s.note) status(s.note);
    if (s.highlight) {
      clear();
      history.hidden = false;
      history.src = s.highlight;
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stop('预览已隐藏，已停止');
  });
  addEventListener('pagehide', () => stop());
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape') $('#cancel').click();
  });
})();
