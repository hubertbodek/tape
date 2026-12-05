# Viewer player and view modes

Design for [#9](https://github.com/hubertbodek/tape/issues/9): custom player controls in the recording viewer, plus the view modes around them.

- `prototype.html` is a single-file, clickable prototype with sample data. Open it in a browser. Press `?` for the shortcuts and `D` to switch light and dark.
- `shots/` holds the nine reference screenshots at 1440×900.

The prototype is a design reference, not production code. It uses a timer instead of a `<video>` element, and the Deck tokens are copied from `apps/ui/src/index.css`.

URL hash parameters set the starting state, for example `prototype.html#mode=theater&panel=1&tape=expanded&theme=light&t=48`.
