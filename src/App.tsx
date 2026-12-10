import { useState } from 'react';
import LongFormEditor from './LongFormEditor';
import ShortsEditor from './ShortsEditor';
import { PlaySquare, Smartphone, Sparkles } from 'lucide-react';
import { ProjectMode } from './types/project';

import { AutoCutLogo } from './components/AutoCutLogo';

export type AppMode = 'home' | 'longform' | 'semantic_vertical' | 'shorts';

export interface AppModeOption {
  id: Exclude<AppMode, 'home'>;
  title: string;
  subtitle: string;
  projectMode?: ProjectMode;
}

export const APP_MODE_OPTIONS: AppModeOption[] = [
  {
    id: 'longform',
    title: 'Long-form Video',
    subtitle: '16:9 Horizontal • AI Semantic Editing',
    projectMode: 'horizontal',
  },
  {
    id: 'semantic_vertical',
    title: 'Semantic Vertical',
    subtitle: '9:16 Portrait • AI Semantic Editing',
    projectMode: 'vertical',
  },
  {
    id: 'shorts',
    title: 'Shorts',
    subtitle: '9:16 Portrait • Manual Quick Edit',
  },
];

export default function App() {
  const [mode, setMode] = useState<AppMode>('home');

  if (mode === 'longform') {
    return <LongFormEditor key="horizontal" mode="horizontal" onBack={() => setMode('home')} />;
  }

  if (mode === 'semantic_vertical') {
    return <LongFormEditor key="vertical" mode="vertical" onBack={() => setMode('home')} />;
  }

  if (mode === 'shorts') {
    return <ShortsEditor key="shorts" onBack={() => setMode('home')} />;
  }

  return (
    <div className="min-h-[100dvh] bg-black text-white flex flex-col items-center justify-center px-5 py-4 select-none font-sans overflow-y-auto">
      <div className="w-full max-w-sm flex flex-col gap-5 my-auto">
        
        <div className="text-center space-y-2.5 flex flex-col items-center">
          <div className="w-14 h-14 drop-shadow-[0_0_15px_rgba(255,255,255,0.15)] text-white">
            <AutoCutLogo className="w-full h-full" />
          </div>
          <div>
            <h1 className="text-2xl font-black tracking-wider uppercase drop-shadow-[0_0_15px_rgba(255,255,255,0.2)]">
              AutoCut
            </h1>
            <p className="text-slate-400 text-[10px] font-bold tracking-[0.2em] uppercase mt-1">
              Turn clips into videos.
            </p>
          </div>
        </div>

        <div className="flex flex-col gap-3">
          <button
            type="button"
            data-mode="longform"
            onClick={() => setMode('longform')}
            className="flex flex-col items-center justify-center gap-2 p-5 rounded-3xl bg-slate-900 border border-slate-800 hover:border-white/30 hover:bg-slate-800/80 active:scale-95 transition-all shadow-xl group relative overflow-hidden"
          >
            <div className="absolute inset-0 bg-gradient-to-br from-white/5 to-transparent opacity-0 group-hover:opacity-100 transition-opacity" />
            <PlaySquare className="w-9 h-9 text-slate-300 group-hover:text-white group-hover:scale-110 transition-all duration-300" />
            <div className="text-center z-10">
              <h2 className="text-lg font-bold mb-0.5">Long-form Video</h2>
              <p className="text-xs text-slate-400 font-medium tracking-wide">16:9 Horizontal • AI Semantic Editing</p>
            </div>
          </button>

          <button
            type="button"
            data-mode="semantic_vertical"
            onClick={() => setMode('semantic_vertical')}
            className="flex flex-col items-center justify-center gap-2 p-5 rounded-3xl bg-slate-900 border border-slate-800 hover:border-white/30 hover:bg-slate-800/80 active:scale-95 transition-all shadow-xl group relative overflow-hidden"
          >
            <div className="absolute inset-0 bg-gradient-to-br from-white/5 to-transparent opacity-0 group-hover:opacity-100 transition-opacity" />
            <div className="relative">
              <Smartphone className="w-9 h-9 text-slate-300 group-hover:text-white group-hover:scale-110 transition-all duration-300" />
              <Sparkles className="w-3.5 h-3.5 text-blue-400 absolute -top-1 -right-2" />
            </div>
            <div className="text-center z-10">
              <h2 className="text-lg font-bold mb-0.5">Semantic Vertical</h2>
              <p className="text-xs text-slate-400 font-medium tracking-wide">9:16 Portrait • AI Semantic Editing</p>
            </div>
          </button>

          <button
            type="button"
            data-mode="shorts"
            onClick={() => setMode('shorts')}
            className="flex flex-col items-center justify-center gap-2 p-5 rounded-3xl bg-slate-900 border border-slate-800 hover:border-white/30 hover:bg-slate-800/80 active:scale-95 transition-all shadow-xl group relative overflow-hidden"
          >
            <div className="absolute inset-0 bg-gradient-to-br from-white/5 to-transparent opacity-0 group-hover:opacity-100 transition-opacity" />
            <Smartphone className="w-9 h-9 text-slate-300 group-hover:text-white group-hover:scale-110 transition-all duration-300" />
            <div className="text-center z-10">
              <h2 className="text-lg font-bold mb-0.5">Shorts</h2>
              <p className="text-xs text-slate-400 font-medium tracking-wide">9:16 Portrait • Manual Quick Edit</p>
            </div>
          </button>
        </div>

        {/* Creator Row */}
        <div className="mt-1 text-center text-[11px] text-slate-500 font-medium tracking-wide flex items-center justify-center gap-1.5 opacity-60 hover:opacity-100 transition-opacity">
          <span>By Sahil</span>
          <span>&middot;</span>
          <a href="https://instagram.com/sahilsleem" target="_blank" rel="noreferrer" className="hover:text-white transition-colors">Instagram</a>
          <span>&middot;</span>
          <a href="https://github.com/sahilsleem" target="_blank" rel="noreferrer" className="hover:text-white transition-colors">GitHub</a>
          <span>&middot;</span>
          <a href="mailto:isahilsaleem@gmail.com" className="hover:text-white transition-colors">Email</a>
        </div>

      </div>
    </div>
  );
}
