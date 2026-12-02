# Braille Spaces

A SillyTavern extension that sends parts of the prompt with braille blank (U+2800) instead of regular spaces. The stored chat, lorebooks and character cards stay unchanged, and World Info keys keep matching.

## What it converts

- The last N chat messages or the whole chat, optionally only character messages
- Activated World Info entries
- The persona description
- Character card fields or single XML tags inside them, chosen per character in the character editor

Only the Chat Completion API is supported. Card texts are not converted in group chats.

## Install

Open Extensions in SillyTavern, choose Install extension and paste the URL of this repository.

## License

MIT
