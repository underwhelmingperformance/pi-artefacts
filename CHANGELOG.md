# Changelog

## 0.0.0

- Use the `artefact` tool in Pi 1.10.0 to create local HTML drafts, publish immutable versions and inspect versions or
  interrupted operations. Edit drafts with Pi's file tools and use `/skill:artefacts-authoring` for workflow guidance.
- Use `/artefacts list` to search titles, descriptions and published HTML text by session, workspace or across the
  active store. Open **Details**, then **Version history**, to browse immutable versions.
- Use `/artefacts usage` to count published versions and their declared payload bytes, not disk usage.
- Use `/artefacts config` to inspect storage settings and save a storage root for the next reload.
- Opt in to application data on publication and use `/artefacts data-grant` to review agent read access in a separate
  trusted local page. After approval, `artefact_data` can read a document for that exact selection.
