import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles.css';
import { applyDisplay, storedDisplay } from './appearance';

// Show the saved appearance before the library opens (no light flash in dark mode).
applyDisplay(storedDisplay());

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
