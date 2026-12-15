# Phase 6.5.2 · Categories, recurring targets and activity

Implemented locally against [the product brief](CATEGORY_GOALS.md). See the [verification handoff](ASTRA_REVIEW_HANDOFF_6_5_2.md) for rollout.

## User flow

In System → Goals, choose **New category** to make Gym without a target. Add Walking to Gym, choose Quantity and steps, then enter 35,000 under Every month. Leave This month only unchecked to repeat. A second weekly amount is optional. The same confirmed walk counts toward both.

In Dashboard choose Gym or press its number key. The daily streak and activity calendar include all Gym activity. Open Walking for the target ring, pacing and Walking amounts. The daily streak stays labeled Gym. All Gym or Escape returns to the category. Category Log offers only that category’s goals. The first three goals are visible and View all opens the rest. The paper still uses #gym and more deeply indented #walking. A checkbox alone never supplies steps.

## Data rules

- Each target version stores its own id, goalId, period, amount and inclusive from/to period keys. No to means recurring. Local Monday and month starts define the keys. Changes default to the next period. Applying to the current period replaces that period's target. The resolver excludes gaps and dates before the first recorded version.
- Legacy weekly and monthly fields continue to work for unversioned cadences. Editing them cannot recover unknown earlier versions. Avoid interpreting older calculated streaks as evidence of historical target values.
- Completion records are deduplicated by task ID and entries by entry ID. The same task and its linked amount earn one category activity. Numeric goals use confirmed amounts. Distinct active dates drive consistency. The category list never combines unlike units.
- Category and individual goal pages use the same activity calculation as inline modules and Manage goals. Archived goals leave their recorded activity in the category. An expired goal stays available to review or retarget.
- Version history travels in the existing goal payload. SQL migration 006 adds target_history and updates both push and bootstrap. Older clients omitting the field preserve existing versions on the server. An edit with a stale numeric base revision returns a conflict. Resolve via Keep mine or Use cloud version. Upgrade all devices before editing versions because older clients do not understand the new timing rules.

## Visual checks

Captured from Chromium with isolated demonstration data.

| View | Desktop | Mobile |
| --- | --- | --- |
| Overview | [Dark](phase652/overview1280.png) | [Light](phase652/overview390.png) |
| Empty category | [Dark](phase652/empty1280.png) | [Light](phase652/empty390.png) |
| One goal | [Dark](phase652/one1280.png) | [Light](phase652/one390.png) |
| Six goals and calendar | [Dark](phase652/gym1280.png) | [Light](phase652/gym390.png) · [320px](phase652/gym320.png) |
| Walking and heatmap | [Dark](phase652/walking1280.png) | [Light](phase652/walking390.png) · [320px](phase652/walking320.png) |
| Goal form | [Dark](phase652/new1280.png) | [Light](phase652/new390.png) |
