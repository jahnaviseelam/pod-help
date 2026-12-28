# PodHelp — Live YouTube Podcast Terminology Assistant

PodHelp is a Chrome Extension (Manifest V3) that listens to YouTube podcasts in real time and displays the meanings of heavy terminology in a sleek side-by-side pop-up.

## Features
- **Real-Time Podcast Listening**:
  - **YouTube Captions Mode (Default)**: Automatically reads YouTube's live caption stream as the podcast plays (works with headphones, no microphone needed).
  - **Live Microphone Mode**: Optional Web Speech API (`SpeechRecognition`) mode for videos without captions.
- **Side-by-Side Floating Pop-up**:
  - Draggable, collapsible Shadow DOM overlay next to the video player.
  - Shows detected tough words with phonetic pronunciation, part of speech, category badge, plain-English meaning, example sentence, and clickable video timestamps to jump back to when the term was spoken.
- **Built-in Local Dictionary (`data/dictionary.json`)**:
  - Includes 100+ curated heavy podcast terms across AI & Tech, Economics, Philosophy, Psychology, Business, Science, Politics & Law, and Advanced Vocabulary.
  - Add your own custom words directly from the side pop-up or bookmark (`★`) terms to your Saved list.
  - Optional online dictionary lookup fallback for rare unknown words.

## How to Install in Chrome
1. Extract `PodHelp.zip` into a folder (or use the project folder directly).
2. Open Chrome and go to `chrome://extensions`.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the extracted `PodHelp` folder.
5. Open any YouTube podcast video — the PodHelp side pop-up will appear automatically!
