import '@testing-library/jest-dom';
import { render } from '@testing-library/react';
import App from '../renderer/App';

// NOTE: this suite currently cannot run under CJS Jest. App → Layout →
// ChatPage pulls an ESM-only dependency tree (react-router v8 uses
// `import.meta`, and the react-markdown / react-syntax-highlighter stack is
// ESM-only), none of which load in Jest's CommonJS runtime. Fixing it needs a
// dedicated test-infra change (native ESM Jest or a full mock surface), which
// is tracked separately from dependency updates.
describe('App', () => {
  it('should render', () => {
    expect(render(<App />)).toBeTruthy();
  });
});
