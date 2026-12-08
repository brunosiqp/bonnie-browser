import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../theme.css';
import './pages.css';

const page = location.hostname;

function Placeholder() {
  return (
    <main className="page">
      <h1>{page === 'newtab' ? 'Bonnie' : page}</h1>
    </main>
  );
}

const dark = matchMedia('(prefers-color-scheme: dark)');
const applyTheme = (): void => {
  document.documentElement.dataset['theme'] = dark.matches ? 'dark' : 'light';
};
applyTheme();
dark.addEventListener('change', applyTheme);
document.title = page === 'newtab' ? 'Start Page' : page.charAt(0).toUpperCase() + page.slice(1);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Placeholder />
  </StrictMode>,
);