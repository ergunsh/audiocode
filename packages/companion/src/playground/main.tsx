import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import '@/styles.css';
import '@/app/arrangement.css';
import '@/features/canvas/canvas.css';
import {Playground} from './Playground';
import './playground.css';

createRoot(document.getElementById('root')!).render(<StrictMode><Playground/></StrictMode>);
