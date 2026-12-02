---
"@knightcodeai/cli": patch
---

Fixed prefilled fields opening with the cursor before the text, such as the search in `/model <term>` and `/login <provider>`, session rename and `/tree` labels. Undo after such a field changes no longer skips a value.
