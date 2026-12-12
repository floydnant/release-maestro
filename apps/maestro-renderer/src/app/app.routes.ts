import { Route } from '@angular/router'
import { webEnv } from '../environments/environment'
import { libraryOnboardingGuard } from './core/guards/library-onboarding.guard'
import { FeedComponent } from './pages/feed/feed.component'
import { HomeComponent } from './pages/home/home.component'
import { PageNotFoundComponent } from './pages/page-not-found/page-not-found.component'

const developmentSettingsRoutes: Route[] = webEnv.production
    ? []
    : [
          {
              path: 'design-system',
              loadComponent: () =>
                  import('./pages/design-system/design-system.component').then(
                      module => module.DesignSystemComponent,
                  ),
          },
          {
              path: 'debug',
              loadComponent: () =>
                  import('./pages/settings/debug/debug.component').then(m => m.DebugComponent),
          },
      ]

export const appRoutes: Route[] = [
    {
        path: '',
        redirectTo: 'home',
        pathMatch: 'full',
    },
    {
        path: 'home',
        component: HomeComponent,
        canActivate: [libraryOnboardingGuard],
    },
    {
        path: 'feed',
        component: FeedComponent,
        canActivate: [libraryOnboardingGuard],
    },
    {
        path: 'tracks',
        loadComponent: () => import('./pages/tracks/tracks.component').then(m => m.TracksComponent),
        canActivate: [libraryOnboardingGuard],
    },
    {
        path: 'albums',
        loadComponent: () => import('./pages/albums/albums.component').then(m => m.AlbumsComponent),
        canActivate: [libraryOnboardingGuard],
    },
    {
        path: 'albums/:albumId',
        loadComponent: () =>
            import('./pages/album-detail/album-detail.component').then(m => m.AlbumDetailComponent),
        canActivate: [libraryOnboardingGuard],
    },
    {
        path: 'artists',
        loadComponent: () => import('./pages/artists/artists.component').then(m => m.ArtistsComponent),
        canActivate: [libraryOnboardingGuard],
    },
    {
        path: 'artists/:artistId',
        loadComponent: () =>
            import('./pages/artist-detail/artist-detail.component').then(m => m.ArtistDetailComponent),
        canActivate: [libraryOnboardingGuard],
    },
    {
        path: 'record-labels',
        loadComponent: () =>
            import('./pages/record-labels/record-labels.component').then(m => m.RecordLabelsComponent),
        canActivate: [libraryOnboardingGuard],
    },
    {
        path: 'record-labels/:recordLabelId',
        loadComponent: () =>
            import('./pages/record-label-detail/record-label-detail.component').then(
                m => m.RecordLabelDetailComponent,
            ),
        canActivate: [libraryOnboardingGuard],
    },
    {
        path: 'genres',
        loadComponent: () => import('./pages/genres/genres.component').then(m => m.GenresComponent),
        canActivate: [libraryOnboardingGuard],
    },
    {
        path: 'genres/:genreId',
        loadComponent: () =>
            import('./pages/genre-detail/genre-detail.component').then(m => m.GenreDetailComponent),
        canActivate: [libraryOnboardingGuard],
    },
    {
        path: 'import',
        loadComponent: () =>
            import('./pages/library-import/library-import.component').then(m => m.LibraryImportComponent),
    },
    // Old settings URLs open the settings dialog over Home.
    { path: 'settings', redirectTo: '/home(modal:settings/library-folders)', pathMatch: 'full' },
    { path: 'settings/:section', redirectTo: '/home(modal:settings/:section)' },
    {
        path: 'settings',
        outlet: 'modal',
        loadComponent: () => import('./pages/settings/settings.component').then(m => m.SettingsComponent),
        children: [
            { path: '', redirectTo: 'library-folders', pathMatch: 'full' },
            { path: 'library', redirectTo: 'library-folders', pathMatch: 'full' },
            {
                path: 'feed',
                loadComponent: () =>
                    import('./pages/settings/feed/feed-settings.component').then(
                        m => m.FeedSettingsComponent,
                    ),
            },
            {
                path: 'library-folders',
                loadComponent: () =>
                    import('./pages/settings/library/library-settings.component').then(
                        m => m.LibrarySettingsComponent,
                    ),
            },
            {
                path: 'apple-mail',
                loadComponent: () =>
                    import('./pages/settings/importers/apple-mail/apple-mail.component').then(
                        m => m.AppleMailImporterComponent,
                    ),
            },
            {
                path: 'diagnostics',
                loadComponent: () =>
                    import('./pages/settings/diagnostics/diagnostics.component').then(
                        m => m.DiagnosticsComponent,
                    ),
            },
            ...developmentSettingsRoutes,
        ],
    },
    {
        path: '**',
        component: PageNotFoundComponent,
    },
]
