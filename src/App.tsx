import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { HostView } from './components/HostView.tsx';
import { LandingPage } from './components/LandingPage.tsx';
import { NavigatorView } from './components/NavigatorView.tsx';
import { MapGyroRemoteView } from './race/MapGyroRemoteView.tsx';
import { RaceControllerView } from './race/RaceControllerView.tsx';

const RaceMultiplayerRoot = lazy(() =>
  import('./race/RaceMultiplayerRoot.tsx').then((m) => ({ default: m.RaceMultiplayerRoot }))
);

function normalizePathname(raw: string): string {
  const trimmed = raw.replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed.toLowerCase();
}

export function App() {
  const [pathname, setPathname] = useState<string>(() =>
    normalizePathname(window.location.pathname)
  );
  const [search, setSearch] = useState<string>(() => window.location.search);

  useEffect(() => {
    const onPopState = () => {
      setPathname(normalizePathname(window.location.pathname));
      setSearch(window.location.search);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = useCallback((nextPath: string) => {
    const url = new URL(nextPath, window.location.origin);
    window.history.pushState({}, '', `${url.pathname}${url.search}`);
    setPathname(normalizePathname(url.pathname));
    setSearch(url.search);
  }, []);

  const params = new URLSearchParams(search);
  const role = params.get('role');
  const room = (params.get('room') ?? 'DEMO01').trim().toUpperCase();

  if (pathname === '/race') {
    if (role === 'navigator') {
      return <RaceControllerView roomId={room} />;
    }
    if (role === 'map-gyro') {
      return <MapGyroRemoteView roomId={room} />;
    }
    return (
      <Suspense
        fallback={
          <div className="race-loading-overlay">
            <div className="race-loading-card">Loading Rally Paddock…</div>
          </div>
        }
      >
        <RaceMultiplayerRoot onNavigate={navigate} />
      </Suspense>
    );
  }

  if (pathname === '/simulation') {
    if (role === 'navigator') {
      return <NavigatorView roomId={room} />;
    }
    return <HostView onNavigate={navigate} />;
  }

  // Backward compatibility for legacy /?role=navigator&room=... QR codes
  if (role === 'navigator') {
    return <NavigatorView roomId={room} />;
  }

  return <LandingPage onNavigate={navigate} />;
}
