# Event Photo Booth

Double-click **Event Photo Booth.app** in Finder and allow camera access when macOS asks. This local build targets Apple silicon and macOS 14 or later.

## Run an event

1. Create or select an event. Choose a camera and click **Capture** or press **⌘↩**.
2. For the supplied two-photo layout, choose **Template → Samples → Padel A4 · Two photos**. Capture twice to fill the empty slots, or choose gallery photos from the two slot menus. **Save Template** keeps the layout for the event. Click a photo in the print preview to select it. Drag to move the photo in any direction at any zoom, use the preview’s **− / +** buttons, pinch, or drag the corner handle to zoom from 1% to 10,000%, or type a percentage and press Return, and use **Reset Crop** to restore the initial fit. Edits are saved per photo placement in the event.
3. For your own layout, choose **Import Artwork…** and pick a PNG or JPEG. Set the paper size and orientation. Use **Add Photo Slot** to add each opening and **Position and crop** to adjust it. Enable **Place photos above artwork** for artwork with opaque placeholders. Leave it off when the photos should show through a transparent overlay.
4. Use **Export → Current layout…** for one JPEG containing all assigned photos. Select photos in the gallery to export the originals. **Reveal Exports** opens Finder for sharing. Use **AirDrop** or **Export…** below the preview to send or save the visible original or framed page. In the gallery, use **Delete** to move selected originals to the macOS Trash.
5. In **Print**, choose a configured printer and the correct paper size, then click **Test Print** or **Print**. The app fits the layout inside the printer’s printable area.

Framed JPEGs are rendered at 300 DPI. Original exports copy the camera JPEG bytes. Originals and event templates live in `~/Pictures/Event Photo Booth Library` by default. Both operators can use the same event on the same macOS account. For separate macOS accounts, use **Library → Choose Library Folder…** on each account and select the same local folder with read and write access for both operators and its contents.

## Build and check

Run `./build.sh` with the macOS Command Line Tools installed to rebuild the signed local app bundle. Run the focused workflow check from this folder.

```sh
xcrun swiftc -swift-version 6 -target "$(uname -m)-apple-macosx14.0" Sources/Composition.swift Sources/Library.swift Sources/Printing.swift Checks/WorkflowCheck.swift -o .build/workflow-check
.build/workflow-check 'Event Photo Booth.app/Contents/Resources/Sample Frame.png'
```
