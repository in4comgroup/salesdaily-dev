#!/usr/bin/env bash
# Run with DATABASE_URL set to the test database. The archive contains all
# rows and columns of the selected tables, across all organizations.
set -euo pipefail
umask 077

: "${DATABASE_URL:?Set DATABASE_URL to the test database connection string}"
table_names=(
    ai_gateway
    ai_model
    ai_process_assignment
    ai_usage_event
    analysis_exclusion
    card
    card_client
    card_contact
    card_user
    client
    client_co_responsible
    client_profile
    contact
    contact_address
    contact_company_link
    contact_link_event
    contact_link_proposal
    deal
    deal_activity
    deal_contact
    deal_funnel_stage
    deal_type
    discovery_blocklist
    industry
    member
    org_identity_entry
    org_profile
    org_setting
    org_setting_log
    organization
    organization_signal_override
    organization_signal_pack
    pipeline_run
    platform_setting
    signal_attribute
    signal_block
    signal_category
    signal_instance
    signal_pack
    signal_pack_override
    signal_registry_change
    signal_relation
    signal_stage_rule
    signal_taxonomy_version
    source
    source_item
    source_item_subject
    source_template
    teardown_log
    topic
    topic_event
    topic_item
    topics_run
    user
)

tables=()
for name in "${table_names[@]}"; do
    tables+=("--table=public.$name")
done

archive=salesdaily-test.dump
partial=$(mktemp "./$archive.XXXXXX")
trap 'rm -f -- "$partial"' EXIT
pg_dump --dbname="$DATABASE_URL" --format=custom --data-only \
    --strict-names "${tables[@]}" --file="$partial"
mv -- "$partial" "$archive"
printf 'Created %s/%s\n' "$PWD" "$archive"
