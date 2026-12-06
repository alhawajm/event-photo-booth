# Event Photo Booth

## Launch the tabbed desktop edition

Install Node.js 22.12 or later on Windows or macOS and run these commands from the checkout:

    npm ci
    npm start

Run npm run build:win to create a portable Windows x64 folder in dist/v1.9.0. Open Event Photo Booth.exe and keep the accompanying files together. On a Mac, run npm run build:mac to create the desktop .app for that Mac's architecture.

## Run an event

1. In **Template**, select **Padel A4 Sample** for two photos, or import your own PNG or JPEG. Draw, move, or resize slots on the page, or enter exact percentages. **Save Template** keeps the layout for this event.
2. In **Camera**, choose **Automatic** or a detected camera in **Camera source**. For the Sony ZV-E10 II, enable USB Streaming on the camera first. The framing grid and the 0/3/5-second countdown are optional. The next empty slot is shown alongside the preview.
3. In **Preview**, review the layout, change an assigned photo, and drag, zoom, or reset its crop. Export the layout at 300 DPI or print it directly. **Original** changes the on-screen view; printing uses the layout.
4. In **Gallery**, star booth captures to favorite them, filter by Favorites or layout use, or select several for export. Framed batches use groups the size of the current layout. On Mac, use **AirDrop** to send selected originals from Gallery or the composed photo from Preview. On Windows, **Share** copies the image to the clipboard.
5. In **Print**, choose a printer, check paper and margins, set copies, and use **Test Print**. Print history records system submissions and keeps a snapshot for reprinting. Check the system queue or printer to confirm delivery. Auto-print is off when the app starts. If enabled with a named printer, it allows five seconds to review and cancel after a capture completes the layout.
6. Choose **Next Layout** on Camera to clear the current assignments and keep the originals in the gallery.

Use **Ctrl+1–5** on Windows or **Command+1–5** on Mac to switch tabs. **Ctrl/Command+Enter** shows Camera and captures, **Ctrl/Command+P** prints the layout, and **Ctrl/Command+S** saves the template. The camera stays connected when switching tabs.

Starred photos appear in the event's **Favorite Photos** tray in Template. Drag one onto a slot to fill it, or drop it on the page to make a free placement. Use Shift while dropping to create a placement over another photo. The **Add to Canvas** button places it in the center without a mouse. Move, resize, rotate, or mirror a selected placement; use **Above artwork** to control which side of the artwork it occupies. Parts beyond the paper edge are cropped in the final layout. **Save Template** keeps the placement geometry for the event; photo assignments are saved with the current layout.

Gallery shows booth captures. Existing originals without source information are kept in the gallery because earlier versions did not distinguish captures from imports.

## Connect a video device on Windows or Mac

In **Camera**, start live preview with **Automatic** or choose a camera by name in **Camera source**. Allow camera access if prompted. Automatic follows newly connected cameras while live preview is running. **Refresh Cameras** refreshes the picker when you reconnect hardware. The booth requests native video up to 4K at 30 fps and shows the actual resolution and frame rate.

- **Sony ZV-E10 II:** Set the camera's [USB Connection Mode to USB Streaming](https://helpguide.sony.net/ilc/2430/v1/en/contents/211h_usb_streaming.html) and connect it with a data cable. The USB Streaming screen on the Sony confirms the connection mode.
- **iPhone on a Mac:** Turn on [Continuity Camera](https://support.apple.com/en-us/102546), sign in with the same Apple Account on both devices, and trust the Mac on the iPhone when connecting by USB. Open the packaged Event Photo Booth app and allow camera access in **System Settings → Privacy & Security → Camera**.
- **Android on Windows or Mac:** On a supported phone, select [Webcam in USB preferences](https://source.android.com/docs/core/camera/webcam). Windows 11 can also expose a compatible linked Android phone as a webcam through [Use as connected camera](https://support.microsoft.com/en-us/windows/apps/phonelink/use-your-mobile-device-s-camera).

If the device is missing, check **Settings → Bluetooth & devices → Cameras** on Windows or the **Video** menu in FaceTime on Mac. Refresh the booth's list once the operating system lists the device.

## Capture full-resolution Sony stills with flash

1. On the ZV-E10 II, switch to still-photo mode and connect to [Sony Imaging Edge Desktop Remote](https://helpguide.sony.net/ilc/2430/v1/en/contents/0903_pc_remote_function.html) with **Remote Shoot (PC Remote)**. Set the attached flash on the camera and wait for it to charge. Use the camera's full-size JPEG setting and configure Remote to save JPEGs to a dedicated folder on the computer.
2. In the booth's **Camera** tab, choose **Sony Remote (full-resolution / flash)**, then **Choose Sony Remote Folder** and select the same folder.
3. Click **Wait for Camera Photo**. When the booth is ready, release the shutter in Sony Remote. The camera controls the attached flash. The booth saves the new JPEG byte for byte and fills the next available layout slot. Use Sony Remote for live view and camera controls in this mode.

For live view inside the booth, select the Sony from **Camera source**. Set Sony [USB Streaming](https://helpguide.sony.net/ilc/2430/v1/en/contents/211h_usb_streaming.html) to 4K and connect via SuperSpeed USB for higher-resolution frames. USB Streaming uses the Sony’s movie mode. [The attached flash fires during still photography](https://helpguide.sony.net/ilc/2430/v1/en/contents/0402C_flash.html). For other cameras that expose still photography and flash to the operating system, use the **Flash** setting in the Camera panel.

Print jobs use a lossless PNG at 300 DPI for the selected paper. The **Print** tab estimates the lowest source resolution at the current placement size and crop. Use the system print dialog to select the paper type and quality supported by the printer.

The default library is **Pictures/Event Photo Booth Library**. The desktop edition and the previous native Mac app use the same event, template, and original-photo files. Choose another location from the Library menu.

## Desktop checks

Run npm test to check layout geometry, event persistence, slot editing, and print job recovery. For an on-site check, capture a two-photo layout, switch through the tabs, and print a test page with the actual camera, printer, and paper.

The previous native Mac release remains available for Apple silicon with macOS 14 or later.

## Native macOS build and check

Run `./build.sh` with the macOS Command Line Tools installed to rebuild the signed local app bundle. Run the focused workflow check from this folder.

```sh
xcrun swiftc -swift-version 6 -target "$(uname -m)-apple-macosx14.0" Sources/Composition.swift Sources/Library.swift Sources/Printing.swift Checks/WorkflowCheck.swift -o .build/workflow-check
.build/workflow-check 'Event Photo Booth.app/Contents/Resources/Sample Frame.png'
```
