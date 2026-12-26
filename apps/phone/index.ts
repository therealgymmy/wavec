// Silent-push wake: defines + registers the background notification
// task at module load. Must stay first — a headless background launch
// mounts no React tree, so this import is the only registration chance.
import './src/pushWake';
import { registerRootComponent } from 'expo';
import { createElement } from 'react';
import App from './App';
import { ErrorBoundary } from './src/ErrorBoundary';

function Root() {
  return createElement(ErrorBoundary, null, createElement(App));
}

registerRootComponent(Root);
