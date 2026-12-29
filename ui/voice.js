(() => {
  'use strict';
  const limit = 4 * 1024 * 1024;
  let active, initialized = false, lastNode, idleLabel;
  function note(text) {
    $('voice-note').hidden = !text;
    $('voice-note').textContent = text;
  }
  function guidance(reason) {
    const hint = /Mac/.test(navigator.platform) ? '在系统设置 › 键盘开启听写，按听写键或自定快捷键。'
      : /Win/.test(navigator.platform) ? '按 Win + H 使用系统语音键入。'
      : '请使用系统输入法的语音输入，或将听写文字粘贴到草稿。';
    note(`${reason} ${hint}`);
    $('draft').focus();
  }
  function current(job) {
    return job === active && selected === job.provider && selected.openai === job.endpoint &&
      thread() === job.thread && !$('draft').disabled && !$('chat').hidden;
  }
  function release(stream) { stream?.getTracks().forEach(track => track.stop()); }
  function finish(job, text = '') {
    if (active !== job) return;
    active = null;
    clearTimeout(job.timer);
    release(job.stream);
    job.parts.length = 0;
    $('voice').textContent = idleLabel;
    $('voice').setAttribute('aria-pressed', 'false');
    note(text);
  }
  function cancel() {
    if (active) finish(active, '已取消语音输入。');
  }
  function failed(job, message) {
    if (active !== job) return;
    const valid = current(job);
    finish(job);
    if (valid) guidance(message);
  }
  async function upload(job) {
    clearTimeout(job.timer);
    release(job.stream);
    job.stream = null;
    if (!current(job)) return finish(job);
    try {
      const blob = new Blob(job.parts, {type:job.mime});
      job.parts.length = 0;
      if (!blob.size || blob.size > limit) return failed(job, '录音为空或超过 4 MiB，请重试。');
      // Never replace another action's confirmation handler on the recording timeout.
      if ($('confirm').open) return finish(job, '其他操作正在等待确认，录音已丢弃。');
      note('录音已停止，尚未上传。');
      if (!await ask('上传录音并转写？', `将通过本机网关把录音（${Math.ceil(blob.size / 1024)} KiB）发送至 ${job.provider.id} · ${job.endpoint}/audio/transcriptions，使用 whisper-1，可能产生费用。转写文字只加入草稿。取消将丢弃录音。`)) {
        return finish(job, '已丢弃录音，未上传。');
      }
      if (!current(job)) return finish(job);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let raw = '';
      for (let i = 0; i < bytes.length; i += 16384) raw += String.fromCharCode(...bytes.subarray(i, i + 16384));
      if (!current(job)) return finish(job);
      $('voice').textContent = '放弃结果';
      note('已提交转写，放弃结果不会撤销上传。');
      const text = await invoke('transcribe', {node:job.provider.id, endpoint:job.endpoint,
        mime:job.mime, audio:btoa(raw), key:session().key});
      if (!current(job)) return finish(job);
      if (!text?.trim()) throw Error();
      const draft = $('draft');
      const next = draft.value + (draft.value && !/\s$/.test(draft.value) ? ' ' : '') + text.trim();
      if (draft.maxLength >= 0 && next.length > draft.maxLength) return finish(job, '草稿长度不足，请缩短后重试。');
      draft.value = next;
      job.thread.draft = draft.value;
      chatControls();
      finish(job, '已加入草稿，请核对后手动发送。');
      draft.focus();
    } catch { failed(job, '转写失败，请检查密钥和服务商是否支持 whisper-1。'); }
  }
  function stop(job) {
    if (active !== job || job.stopped) return;
    job.stopped = true;
    clearTimeout(job.timer);
    $('voice').textContent = '取消';
    try { job.recorder.stop(); }
    catch { failed(job, '录音中断。'); }
  }
  async function voice(event) {
    event.preventDefault();
    if (active) {
      if (active.recorder?.state === 'recording' && !active.stopped) stop(active);
      else cancel();
      return;
    }
    if (!selected || $('draft').disabled) return note('请先配置密钥并选择模型，等待对话结束。');
    if (!selected.openai || session().wire !== 'openai') return guidance('当前协议不支持 OpenAI 转写。');
    const Recorder = window.MediaRecorder;
    const mime = ['audio/mp4', 'audio/webm'].find(type => Recorder?.isTypeSupported?.(type));
    if (!mime || !navigator.mediaDevices?.getUserMedia) return guidance('当前环境不支持录音。');
    const job = active = {provider:selected, endpoint:selected.openai, thread:thread(), mime, parts:[]};
    $('voice').textContent = '取消';
    note('正在请求麦克风权限，录音仅保留在内存中。');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({audio:true});
      if (!current(job)) { release(stream); return finish(job); }
      job.stream = stream;
      const recorder = job.recorder = new Recorder(stream, {mimeType:mime});
      recorder.ondataavailable = e => { if (job === active && e.data.size) job.parts.push(e.data); };
      recorder.onstop = () => job.stopped ? upload(job) : failed(job, '录音意外中断。');
      recorder.onerror = () => failed(job, '录音失败。');
      recorder.start();
      $('voice').textContent = '停止录音';
      $('voice').setAttribute('aria-pressed','true');
      note('录音中 · 最长 60 秒 · Esc 丢弃 · 停止后确认才会上传。');
      job.timer = setTimeout(() => stop(job), 60000);
    } catch { failed(job, '无法录音，请检查麦克风权限。'); }
  }
  function sync() {
    if (!initialized) return;
    if (active && !current(active)) cancel();
    const node = selected?.id || null;
    if (node === lastNode) return;
    lastNode = node;
    invoke('island', {action:'sync', node}).catch(() => { lastNode = undefined; });
  }
  function init() {
    if (initialized) return;
    initialized = true;
    idleLabel = $('voice').textContent;
    $('voice').type = 'button';
    $('voice').onclick = voice;
    $('voice-note').setAttribute('role', 'status');
    $('island-toggle').onclick = async () => {
      $('island-toggle').disabled = true;
      try {
        const shown = await invoke('island', {action:'toggle', node:selected?.id || null});
        toast(shown ? '已显示悬浮窗' : '已隐藏悬浮窗');
      } catch { toast('悬浮窗操作失败'); }
      finally { $('island-toggle').disabled = false; }
    };
    window.addEventListener('keydown', e => { if (e.key === 'Escape') cancel(); });
    window.addEventListener('pagehide', cancel);
    document.addEventListener('visibilitychange', () => { if (document.hidden) cancel(); });
    sync();
  }
  window.TDVoice = {init, sync, cancel};
})();
