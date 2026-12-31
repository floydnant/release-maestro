# In-app diagnostics and report builder

Settings lets listeners open the local log folder or copy its path. A reader can follow a scan,
import or playback failure using the structured records and the guide in that folder.

## Why this is out of scope

Investigating slow imports called for evidence about queue delays and server responses. The logs
can answer those questions without maintaining another window, a live event stream, a separate
history store and a report builder. A window that inspects individual requests also needs extra
privacy controls because release URLs reveal listening interests.

Revisit this if a recurring support task needs information the files cannot safely provide.

## Prior requests

- [MAE-199](https://linear.app/floyd-haremsa/issue/MAE-199) for live logs and active operations
- [MAE-200](https://linear.app/floyd-haremsa/issue/MAE-200) for Bandcamp traffic and import history
- [MAE-201](https://linear.app/floyd-haremsa/issue/MAE-201) for report previews and exports
