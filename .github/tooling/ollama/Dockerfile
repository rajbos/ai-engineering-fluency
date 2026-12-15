# Version pin for the Ollama image that names tools in check-toolnames.yml.
# Nothing builds this file: start_ollama.sh runs the image on the FROM line.
# It exists because Dependabot updates Dockerfiles but not `services:` images
# in workflows. lint-toolnames.yml runs the real model when this line changes.
FROM ollama/ollama:0.23.4@sha256:7ffd891da3e9e278d042c856c0fbe1b10fa03ed1791471377dde331eae4ea834
