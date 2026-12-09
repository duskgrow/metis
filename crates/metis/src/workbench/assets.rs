//! Bundled icon asset source for the Metis workbench.
//!
//! `gpui_kit::assets::Assets` only embeds the default component icon set.
//! Icons from the full `gpui_kit::assets::IconName` catalog that Metis uses
//! directly (such as composer attachment icons) must be bundled explicitly so
//! GPUI can load their SVGs at runtime without pulling in `AllAssets`.

use std::borrow::Cow;

use gpui_kit::{AssetSource, Result, SharedString};

gpui_kit::assets::icon_assets!(ExtraWorkbenchIcons, [Paperclip, Image, X]);

/// Composite asset source bundling Metis's extra workbench icons on top of
/// `gpui_kit::assets::Assets`.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct WorkbenchAssets;

impl AssetSource for WorkbenchAssets {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        if let Some(bytes) = ExtraWorkbenchIcons.load(path)? {
            return Ok(Some(bytes));
        }
        gpui_kit::assets::Assets.load(path)
    }

    fn list(&self, path: &str) -> Result<Vec<SharedString>> {
        let mut entries = ExtraWorkbenchIcons.list(path)?;
        for entry in gpui_kit::assets::Assets.list(path)? {
            if !entries.contains(&entry) {
                entries.push(entry);
            }
        }
        Ok(entries)
    }
}

#[cfg(test)]
mod tests {
    use gpui_kit::{AssetSource as _, assets::IconName as AssetIconName};

    use super::WorkbenchAssets;

    #[test]
    fn workbench_assets_loads_all_used_workbench_and_default_icons() {
        let required_icons = [
            AssetIconName::Paperclip,
            AssetIconName::Image,
            AssetIconName::X,
            AssetIconName::File,
            AssetIconName::Folder,
            AssetIconName::TriangleAlert,
        ];

        for icon in required_icons {
            let path = icon.path();
            let bytes = WorkbenchAssets
                .load(&path)
                .unwrap_or_else(|err| panic!("failed to load workbench icon {path}: {err}"))
                .unwrap_or_else(|| panic!("workbench icon is missing: {path}"));
            assert!(!bytes.is_empty(), "workbench icon is empty: {path}");
        }

        let listed = WorkbenchAssets.list("icons/").expect("list icon assets");
        for icon in required_icons {
            let path = icon.path();
            assert!(
                listed.contains(&path),
                "listed icon assets should include {path}"
            );
        }
    }
}
