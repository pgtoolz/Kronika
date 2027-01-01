//! Native-only routes around the shared recorded-data parser.

pub(crate) use kronika_api::{MAX_QUERY_BYTES, MAX_SNAPSHOT_PAGE_SIZE, RouteError};
pub(crate) use kronika_query::{Order, RelationGroup};

/// A parsed native web route.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Route {
    Recorded(Box<kronika_api::Route>),
    Export(kronika_slice::SliceRange),
    McpAccess,
    InstanceLabel,
    ArchiveSources,
    ArchiveProgress { from: i64, to: i64 },
}

pub(crate) fn parse(path: &str, query: Option<&str>) -> Result<Route, RouteError> {
    let query = query.unwrap_or("");
    match path {
        "/api/export" => crate::export::parse(query).map(Route::Export),
        "/api/mcp-access" => native(query, Route::McpAccess),
        "/api/instance-label" => native(query, Route::InstanceLabel),
        "/api/archive-sources" => native(query, Route::ArchiveSources),
        "/api/archive-progress" => archive_progress(query),
        _ => kronika_api::parse(path, Some(query))
            .map(Box::new)
            .map(Route::Recorded),
    }
}

fn native(query: &str, route: Route) -> Result<Route, RouteError> {
    if kronika_api::query_pairs(query)?.is_empty() {
        Ok(route)
    } else {
        Err(RouteError::BadParameter("query".to_owned()))
    }
}

fn archive_progress(query: &str) -> Result<Route, RouteError> {
    let mut from = None;
    let mut to = None;
    for (name, value) in kronika_api::query_pairs(query)? {
        let target = match name {
            "from" if from.is_none() => &mut from,
            "to" if to.is_none() => &mut to,
            _ => return Err(RouteError::BadParameter(name.to_owned())),
        };
        *target = Some(
            value
                .parse::<i64>()
                .map_err(|_error| RouteError::BadParameter(name.to_owned()))?,
        );
    }
    let from = from.ok_or_else(|| RouteError::BadParameter("from".to_owned()))?;
    let to = to.ok_or_else(|| RouteError::BadParameter("to".to_owned()))?;
    if from > to {
        return Err(RouteError::BadParameter("from".to_owned()));
    }
    Ok(Route::ArchiveProgress { from, to })
}

#[cfg(test)]
#[path = "tests/route.rs"]
mod tests;
