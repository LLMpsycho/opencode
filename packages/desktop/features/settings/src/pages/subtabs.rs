//! Shared flat inline pill sub-tabs (`tabs-v2` pill in `.settings-subtabs`), matching
//! `Settings › Extensions` (`MCPs | Plugins | Skills`), used by `Models` and `Projects`. Plugins
//! add tabs to `Models`.

use opencode_i18n::t;
use opencode_ui::focus::FocusExt;
use opencode_ui::palette::Pal;
use opencode_ui::virtual_key::with_prefixed_key;
use rune::{Color, El, TextStyle, Tx, row, text};

use super::Page;
use crate::host::{PluginPageGroup, PluginPageMeta, PluginPageState, SettingsHost};

const TAB: TextStyle = TextStyle::new(13.0, 440.0).lh(16.0).tracking(-0.04);

#[inline(never)]
fn pill_face(p: &Pal, prefix: &str, id: &str, label: &str, picked: bool) -> El {
    let edge = if picked { p.border_muted } else { Color::TRANSPARENT };
    let label_el = text(label).font(TAB).color(if picked { p.text } else { p.muted });
    let label_el = if picked { label_el } else { label_el.group_color(p.text) };
    let pill = with_prefixed_key(prefix, id, |k| row().key(k))
        .role("tab")
        .label(label.to_owned())
        .focusable(true)
        .focus_selected(picked)
        .focus_default(p)
        .hover_group_focus()
        .h(24.0)
        .center()
        .radius(6.0)
        .border(0.5, edge)
        .border_layout()
        .child(row().px(8.0).border(0.5, Color::TRANSPARENT).border_layout().center().child(label_el));
    if picked { pill.fill(p.layer3) } else { pill.hover(p.layer3) }
}

fn bar<H: SettingsHost + 'static>(
    p: &Pal,
    bar_key: &'static str,
    prefix: &'static str,
    aria_label: &'static str,
    active: &Page,
    items: &[(&str, &str, Page)],
) -> El {
    let pills = items.iter().map(|(id, label, target)| {
        let picked = target == active;
        let to = target.clone();
        pill_face(p, prefix, id, label, picked).on_press(move |s: &mut H, tx: &mut Tx| {
            if s.settings_pages().page != to {
                super::open_page(s, to.clone(), tx);
            }
        })
    });
    row()
        .key(bar_key)
        .role("tablist")
        .label_static(aria_label)
        .focus_group()
        .w_full()
        .gap(6.0)
        .children(pills)
}

/// The plugin pages that are tabs on Models, in plugin order.
pub(crate) fn plugin_tabs(pages: &[PluginPageMeta]) -> impl Iterator<Item = &PluginPageMeta> {
    pages.iter().filter(|p| p.group == PluginPageGroup::Models)
}

/// `Models | Roles` and plugins' inline sub-tabs: Roles while `Experimental › Model roles` is
/// enabled, then each plugin's. None when Models would be the only tab, or `active` isn't one.
pub(crate) fn models<H: SettingsHost + 'static>(s: &dyn SettingsHost, p: &Pal, active: &Page) -> Option<El> {
    let pages = s.plugin_pages();
    let mut items = vec![("models", t!("settings.models.title"), Page::Models)];
    if s.settings().model_roles() {
        items.push(("roles", t!("settings.roles.title"), Page::Roles));
    }
    items.extend(plugin_tabs(&pages).map(|tab| (tab.id.as_str(), tab.title.as_str(), Page::Plugin(tab.id.clone()))));
    if items.len() < 2 || !items.iter().any(|(_, _, page)| page == active) {
        return None;
    }
    Some(bar::<H>(p, "settings-models-tabs", "settings-models-tab-", t!("settings.models.title"), active, &items))
}

/// Shows Models instead of a plugin's tab that is gone. Its page no longer says it was a tab, so
/// the open one is noted while it's listed.
pub(super) fn poll(s: &mut dyn SettingsHost, tx: &mut Tx) -> bool {
    if !s.settings_open() {
        return false;
    }
    let st = s.settings_pages();
    let Page::Plugin(id) = &st.page else { return false };
    let noted = st.models_tab.as_ref() == Some(id);
    match s.plugin_page_state(id) {
        PluginPageState::Listed(PluginPageGroup::Models) if !noted => {
            let id = id.clone();
            s.settings_pages_mut().models_tab = Some(id);
            false
        }
        PluginPageState::Gone if noted => {
            super::open_page(s, Page::Models, tx);
            true
        }
        _ => false,
    }
}

/// `Projects | Worktrees` inline sub-tabs for the root `Projects` page.
pub(crate) fn projects<H: SettingsHost + 'static>(p: &Pal, active: &Page) -> El {
    let items = [
        ("projects", t!("settings.tab.projects"), Page::Projects),
        ("worktrees", t!("settings.tab.workspaces"), Page::Worktrees),
    ];
    bar::<H>(p, "settings-projects-tabs", "settings-projects-tab-", t!("settings.tab.projects"), active, &items)
}