import React, { lazy, Suspense } from 'react';

const RoomDashboardApp = lazy(() =>
  import('./RoomDashboardApp').then((m) => ({ default: m.RoomDashboardApp }))
);
const ShareDownloadPage = lazy(() =>
  import('./components/ShareDownloadPage').then((m) => ({ default: m.ShareDownloadPage }))
);

function getScopedShareTokenFromLocation(): string | null {
  if (typeof window === 'undefined') return null;
  const match = window.location.pathname.match(/^\/s\/([^/?#]+)/);
  if (!match || !match[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export const App: React.FC = () => {
  const shareToken = getScopedShareTokenFromLocation();
  if (shareToken) {
    return (
      <Suspense fallback={null}>
        <ShareDownloadPage token={shareToken} />
      </Suspense>
    );
  }
  return (
    <Suspense fallback={null}>
      <RoomDashboardApp />
    </Suspense>
  );
};

export default App;
