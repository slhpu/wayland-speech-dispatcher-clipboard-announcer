# Clipboard Announcer for Orca Screen Reader

A GNOME Shell extension designed for Wayland that automatically announces copied text, single files, folders, or multiple items via Speech Dispatcher (spd-say) to support Orca screen reader users.

## Note on limitations:

I have set a limit on the number of folders/files the extension will announce at 200.
The extension cannot distinguish between a copy or cut event under wayland, and cannot announce paste events, as these are still restricted to the application being pasted into, but it is still a big step up from total silence and more useful in my oppinion than something like gpaste.

##  Features:

- Automatic speech notifications when text, files, folders, image binary data or unknown binary data are added to the clipboard.
  
- On-demand clipboard inspection shortcut to read current clipboard contents or item counts.

  By default this keyboard shortcut is: `Ctrl + Super + C`

  This can be changed in the preferences.
  
- Preferences slider to adjust the voice rate, set to 50 by default.

- Spin button in the preferences to adjust the inspect clipboard announcement for number of text characters.

- Privacy mode to protect against the inspection shortcut from announcing passwords or other sensitive information, this can be toggled in the preferences or set to a keyboard shortcut.

  This is: `Ctrl + Super + P` By default.
  
- Handles Files, Folders, image binary data, empty clipboard, all standard URI and rich and non rich text formats, with fallbacks for unknown data.

- gettext locale language support for the following languages, translations are machine generated:

   - Spanish
  
   - Italian
  
   - French
  
   - Russian
  
   - German
  
   - Brazilian Portuguese
  
   - Simplified Chinese
  
   - Polish
  
   - Swedish
  
   - Hindi
  
   - Arabic

## Installation: 

First install the Gnome Extension Manager

On fedora 44/45 via flatpak

```
flatpak remote-add --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
```

You can then search the software store for the gnome extension manager or run

```
flatpak install flathub com.mattjakeman.ExtensionManager
```

On Ubuntu 26.04 run

```
sudo apt update && sudo apt install gnome-shell-extension-manager
```

Next, clone or download this repository into your local GNOME extensions directory:

Before you run the below command, ensure you have git installed.

On fedora.

```
sudo dnf install git
```

On Ubuntu.


```
sudo apt update && sudo apt install git
``` 

Now clone the repository.

```
git clone https://github.com/slhpu/wayland-speech-dispatcher-clipboard-announcer.git ~/.local/share/gnome-shell/extensions/clipboard-announcer@accessibility.local
```

Restart GNOME Shell or log out and back in.

Enable the extension using Extension Manager or via terminal: 

```
gnome-extensions enable clipboard-announcer@accessibility.local
```

## Update and Fresh Install

To update the extension use the following command:

```
git -C ~/.local/share/gnome-shell/extensions/clipboard-announcer@accessibility.local pull
```

To do a fresh install follow these steps:

- Make a backup of the extension just in case:

  ```
  mkdir -p ~/Extensions/
  ```

  ```
  cp -r ~/.local/share/gnome-shell/extensions/clipboard-announcer@accessibility.local ~/Extensions/
  ```

- Delete the original extension folder:

  ```
  rm -rf ~/.local/share/gnome-shell/extensions/clipboard-announcer@accessibility.local
  ```

- Remove dconf settings:

  ```
  dconf reset -f /org/gnome/shell/extensionn/clipbaord-announcer/
  ```

- Re-clone the extension:

  ```
  git clone https://github.com/slhpu/wayland-speech-dispatcher-clipboard-announcer.git ~/.local/share/gnome-shell/extensions/clipboard-announcer@accessibility.local
  ```
  
## Helpful Wayland Orca tips:

1. Orca does not work perfectly in Wayland yet, so it's useful to have a reset script tied to a keyboard shortcut, I use the below script, which you can copy and save, then give it execute permissions:

```
#!/bin/bash
pkill -9 -u "$USER" -x orca
pkill -9 -u "$USER" -f 'speech-dispatcher'
pkill -9 -u "$USER" -x 'sd_.*'
sleep 1
speech-dispatcher --spawn
sleep 1
# spd-say -r 60 "speech reset" >/dev/null 2>&1
setsid orca >/dev/null 2>&1 &
```

Save this script somewhere useful like a folder called Scripts in your home directory, then navigate to that directory and run.

```
chmod +x name-of-script.sh
```

Go to settings > Keyboard > Keyboard Shortcuts > Custom Keyboard Shortcuts

Add a new shortcut and call it what you want, in the command field enter the full path to the script e.g. /home/YOUR_USER_NAME/Scripts/name-of-script.sh

Choose a keyboard shortcut and press add.

2. Flat review copy: Flat review copy commands won't work, but you can use the Show flat review contents option instead, which will bring up a window of the flat review contents as text that you can copy.

Go to Orca settings > Commands > Flat Review > Show Flat Review Contents and set a shortcut for it.

## License 

This project is licensed under the GNU General Public License v3.0.

## About 

This extension was built using the help of AI tools, but has been checked and edited by the author.

I will not be updating this extension regularly except for my own use, as I do not have the expertise or time to take on a full extension maintainer role. 
If anyone would like to fork this extension and package and maintain it for download through the extension manager then please do so with my thanks.
