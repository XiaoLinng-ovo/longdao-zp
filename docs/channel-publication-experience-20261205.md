# BOSS recruitment type and experience linkage

## Platform evidence

On 2026-12-05, an isolated desktop restored the explicitly selected saved BOSS session and opened the real publish form through AT-SPI. No final publish action was performed. All four types were inspected, then the type was restored to social full-time and the diagnostic session was closed.

| Recruitment type | Experience behavior |
| --- | --- |
| Social full-time | Selectable: 不限 / 1年以内 / 1-3年 / 3-5年 / 5-10年 / 10年以上 |
| Campus graduate | Disabled, fixed display: 在校/应届 |
| Internship | Disabled, fixed display: 在校/应届 |
| Part-time | Same selectable options as social full-time |

The rendered campus/internship experience container included `ui-select-disabled`; these are not equivalent to unrestricted experience.

## Implementation

- Shared contracts define the verified options and fixed-field rules.
- The publication page disables experience until a recruitment type is selected. Fixed types automatically use `graduate`, displayed as 在校/应届.
- Switching to a selectable type clears an incompatible value to `null`, requiring an explicit choice. Compatible selections remain unchanged.
- Legacy incompatible drafts are aligned in the editor and marked dirty. They are not silently replaced with unrestricted experience or written to the database.
- Incomplete drafts may save `null`. Non-null incompatible combinations are rejected by parsing; incomplete or incompatible experience blocks execution start and prepare.
- The desktop executor's graduate label matches the observed fixed BOSS value.

## Scope limits

This change does not implement the additional campus graduation/deadline fields, internship requirements, or part-time settlement/time/deadline fields observed on BOSS. The existing fail-closed unknown-row check still prevents a complete publish confirmation for those unadapted forms. Experience linkage is not evidence of successful full publication.

Changes are in the source workspace. The production release and desktop image must be rebuilt and switched before the running 5174 service uses these changes. No database migration is required.
