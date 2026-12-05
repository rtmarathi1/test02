'use strict';
/* CTR — bar replay: click any historical bar (Alt+Click) or drag the slider to choose a
   start bar, Play/Pause (Space), single-bar Step (→) and Step-Back (←), 1x/2x/5x/10x
   speed, Exit (live updates resume). During replay the orchestrator re-feeds the series
   with bars.slice(0, idx+1) so overlays, indicators and the legend stay consistent —
   closed bars only. The orchestrator paints a vertical REPLAY CURSOR line on the active
   bar (CTO.paint reads CTR.active/idx). */
(function(){
const CTR = {
  active: false, idx: 0, playing: false, speed: 2, timer: null, onStep: null, onExit: null, signals: [],
  SPEEDS: [1, 2, 5, 10],

  start(idx){
    if(!CTE.bars.length) return;
    this.active = true;
    this.idx = Math.max(20, Math.min(CTE.bars.length - 1, idx != null ? idx : Math.floor(CTE.bars.length * 0.6)));
    this.playing = false;
    this.loadSignals();
    this.emit();
  },
  async loadSignals(){
    this.signals = [];
    try{
      const st = ((await api('GET','/strategies',undefined,{toast:false})).body||{}).strategies || [];
      if(st[0]){
        const r = await api('POST','/research/replay',{ strategyId: st[0].id, symbol: CTE.sym,
          interval: CTE.tf === '1D' ? '1d' : CTE.tf.toLowerCase(), range: CTE.tfInfo().range },undefined,{toast:false});
        this.signals = ((r.body||{}).signals || []).filter(s => s.i != null);
      }
    }catch(e){ /* replay works without signals */ }
    this.emit();
  },
  emit(){ if(this.onStep) this.onStep(); },
  play(){ if(!this.active) return; this.playing = true;
    clearInterval(this.timer);
    this.timer = setInterval(()=>{
      if(this.idx >= CTE.bars.length - 1){ this.pause(); return; }
      this.idx++; this.emit();
    }, Math.max(60, 600 / this.speed));
  },
  pause(){ this.playing = false; clearInterval(this.timer); },
  toggle(){ this.playing ? this.pause() : this.play(); },
  step(){ if(!this.active) return; this.pause(); if(this.idx < CTE.bars.length - 1){ this.idx++; this.emit(); } },
  stepBack(){ if(!this.active) return; this.pause(); if(this.idx > 1){ this.idx--; this.emit(); } },
  jumpTo(i){
    if(!this.active) return;
    this.pause();
    this.idx = Math.max(20, Math.min(CTE.bars.length - 1, i));
    this.emit();
  },
  setSpeed(s){ this.speed = s; if(this.playing) this.play(); },
  exit(){ this.active = false; this.playing = false; clearInterval(this.timer); if(this.onExit) this.onExit(); this.emit(); },
};

window.CTR = CTR;
})();
