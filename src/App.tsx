import { HostView } from './components/HostView.tsx';
import { NavigatorView } from './components/NavigatorView.tsx';

export function App() {
  const params = new URLSearchParams(window.location.search);
  const role = params.get('role');
  const room = (params.get('room') ?? 'DEMO01').trim().toUpperCase();

  if (role === 'navigator') {
    return <NavigatorView roomId={room} />;
  }

  return <HostView />;
}
