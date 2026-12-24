import React, { Suspense } from 'react';
import { RouteLoadingShell } from './components/LoadingShells';
import {
  LazyJoinRoomPage,
  LazyRoomDashboardApp,
  LazyShareDownloadPage,
} from './utils/lazyRegistry';
import { useTranslation } from './i18n';

const RoomDashboardApp = LazyRoomDashboardApp.Component;
const ShareDownloadPage = LazyShareDownloadPage.Component;
const JoinRoomPage = LazyJoinRoomPage.Component;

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

function isJoinRoomRouteFromLocation(): boolean {
  if (typeof window === 'undefined') return false;
  return /^\/join\/?$/.test(window.location.pathname);
}

export const App: React.FC = () => {
  const { t } = useTranslation();
  if (isJoinRoomRouteFromLocation()) {
    return (
      <Suspense fallback={<RouteLoadingShell statusText={t('joinRoom.loading')} />}>
        <JoinRoomPage />
      </Suspense>
    );
  }
  const shareToken = getScopedShareTokenFromLocation();
  if (shareToken) {
    return (
      <Suspense fallback={<RouteLoadingShell statusText={t('shareDownload.loading')} />}>
        <ShareDownloadPage token={shareToken} />
      </Suspense>
    );
  }
  return (
    <Suspense fallback={<RouteLoadingShell />}>
      <RoomDashboardApp />
    </Suspense>
  );
};

export default App;
