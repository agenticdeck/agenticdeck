import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { AppDialogHost } from './components/AppDialogHost';
import './styles/index.css';
import { inGamingMode } from './utils/keychain-lock';
import { installPageSelects } from './utils/page-select';

if (inGamingMode()) installPageSelects();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
    <AppDialogHost />
  </React.StrictMode>
);
